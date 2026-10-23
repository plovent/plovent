/**
 * Prompts (API.md §5.42), held to PostHog's tests of its managed prompts at
 * `019dfc5109`: `posthog/api/test/test_llm_prompt.py`, every class of it —
 * `TestLLMPromptAPI`, `TestLLMPromptConfigAPI`, `TestLLMPromptLabelsAPI`,
 * `TestLLMPromptDependenciesAPI` and the serializers' and label names'
 * `NoDB` classes — and `posthog/storage/test/test_llm_prompt_cache.py`'s,
 * seen over HTTP through the location's cache of the SDKs' path. Each test is
 * named after PostHog's, a parameterized one's rows as `parameterized` names
 * them. They run over a project's real `LibraryDO` on `node:sqlite`, its clock
 * the test's; where PostHog's tests write a model with the ORM, these write
 * the object's tables.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - Routes are `/v0/prompts/{name}…`; `resolve/name/{name}/` is `…/versions`;
 *   PostHog's own path, `/posthog/api/environments/@current/llm_prompts/…`,
 *   is the SDKs' fetch, its answers kept a minute by the location.
 * - A list is `{prompts, count, has_more, next_offset}` on `/v0`, and DRF's
 *   page at the SDKs' path.
 * - Errors are this API's: `{type, code, detail, attr, extra}`; PostHog's
 *   `current_version`, `edit_index`, `referencing_prompts` and
 *   `reference_name` are under `extra`. The SDKs' path keeps PostHog's bare
 *   `{"detail"}` and `reference_name` for its misses.
 * - `created_by` is a token's id, and filters as `created_by`.
 * - A read-only field sent is refused by name, not ignored.
 * - Reference resolution is always on: PostHog's `prompt-partials` flag is
 *   not here.
 *
 * Left out, each a thing Plovent does not have: the activity log (5 cases),
 * the `$llm_prompt_fetched` event (2), request throttles (4), the ORM's
 * refresh fallback, a cache entry from before configs, the flag turned off
 * (1), a reference lookup failing in a database outage, Postgres's deadlocks,
 * and a non-numeric `created_by_id`; of the cache's tests, its Redis and S3
 * tiers' generation markers, outages and legacy entries (9).
 */

import { uuidT } from "@plovent/schema";
import {
	Library,
	LibraryDO,
	MAX_ACTIVE_REFERENCE_RESULTS,
	MAX_PROMPT_PAYLOAD_BYTES,
	MAX_PROMPT_REFERENCES,
	MAX_PROMPT_VERSION,
	objectLibrary,
	pythonJson,
	savepoints,
} from "@plovent/library";
import { utf8Size } from "@plovent/skills";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { memoryEndpointCache } from "./endpoints.ts";
import { OPERATIONS } from "./operations.ts";
import { forgetPrompts, labelName } from "./prompts.ts";
import { iso } from "./time.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const TOKEN = "phc_prompts_test";
const ORIGIN = "https://plovent.example";
const SDK = "/posthog/api/environments/@current/llm_prompts";

type Json = Record<string, unknown>;

interface Answer {
	status: number;
	body: Json;
	headers: Headers;
}

/**
 * A project for these tests: the API over a real `LibraryDO` on
 * `node:sqlite`, the location's cache in memory, both on the test's clock;
 * each call to the object counted, as PostHog's tests count its loader.
 */
function promptsProject(options: { id?: string; token?: string; cache?: boolean } = {}) {
	const id = options.id ?? "test";
	const sql = nodeSql();
	let now = Date.parse("2026-10-07T12:00:00Z");
	const env: ApiEnv = {
		ADMIN_TOKEN: ADMIN,
		PROJECT_ID: id,
		PROJECT_TOKEN: options.token ?? TOKEN,
	};
	const tokens = new MemoryTokenStore();
	const object = new LibraryDO(
		{ storage: { sql, transactionSync: savepoints(sql) } } as never,
		{} as never,
	);
	const asked: string[] = [];
	const counted = new Proxy(object, {
		get(target, key, receiver) {
			const value: unknown = Reflect.get(target, key, receiver);
			if (typeof value !== "function" || typeof key !== "string") return value;
			return (...args: unknown[]) => {
				asked.push(key);
				return (value as (...a: unknown[]) => unknown).apply(target, args);
			};
		},
	});
	const library = objectLibrary({ getByName: () => counted } as never, id);
	const cache = memoryEndpointCache(() => now);
	const api: ApiOptions = {
		tokens,
		now: () => now,
		library,
		...(options.cache === false ? {} : { promptCache: cache }),
	};
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		token = ADMIN,
	): Promise<Answer> => {
		const response = await handleApi(
			new Request(`${ORIGIN}${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			env,
			api,
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return {
			status: response.status,
			body: text ? (JSON.parse(text) as Json) : {},
			headers: response.headers,
		};
	};
	const issue = async (scopes: string[]): Promise<string> => {
		const made = await call("POST", "/v0/tokens", { label: "test", scopes });
		if (made.status !== 201) throw new Error(`no token: ${JSON.stringify(made.body)}`);
		return made.body.token as string;
	};
	return {
		id,
		sql,
		call,
		issue,
		cache,
		/** The object's calls of this name since the last `forget`. */
		asks: (name: string) => asked.filter((one) => one === name).length,
		forget: () => {
			asked.length = 0;
		},
		/** The object's work, straight to its tables, as PostHog's tests write a model. */
		work: new Library(sql, { transact: savepoints(sql) }),
		now: () => now,
		later: (ms = 1000) => {
			now += ms;
		},
	};
}

type Project = ReturnType<typeof promptsProject>;

interface Row {
	name?: string;
	prompt?: unknown;
	config?: Json | null;
	version?: number;
	is_latest?: boolean;
	deleted?: boolean;
	by?: string;
}

/**
 * PostHog's `create_prompt_version` and `_make_prompt`: a version row written
 * straight to the object's tables, past every check, a moment after the last,
 * as `LLMPrompt.objects.create` writes one. No references are recorded.
 */
function seed(p: Project, row: Row = {}): { id: string; seq: number; created_at: number } {
	p.later(1);
	const at = p.now();
	const id = uuidT(at);
	const content = row.prompt ?? "Prompt content";
	p.sql.db
		.prepare(
			`INSERT INTO prompts (id, name, version, is_latest, deleted, prompt, is_text, size_bytes,
				version_description, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
		)
		.run(
			id,
			row.name ?? "my-prompt",
			row.version ?? 1,
			(row.is_latest ?? true) ? 1 : 0,
			row.deleted ? 1 : 0,
			JSON.stringify(content),
			typeof content === "string" ? 1 : 0,
			utf8Size(pythonJson(content)),
			row.by ?? "admin",
			at,
			at,
		);
	const { seq } = p.sql.db.prepare("SELECT seq FROM prompts WHERE id = ?").get(id) as {
		seq: number;
	};
	if (row.config)
		p.sql.db
			.prepare("INSERT INTO prompt_configs (prompt_seq, config) VALUES (?, ?)")
			.run(seq, JSON.stringify(row.config));
	return { id, seq, created_at: at };
}

/** PostHog's `LLMPromptLabel.objects.create`. */
function seedLabel(p: Project, promptName: string, label: string, seq: number): void {
	p.sql.db
		.prepare(
			`INSERT INTO prompt_labels (id, prompt_name, name, prompt_seq, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, 'admin', ?, ?)`,
		)
		.run(uuidT(p.now()), promptName, label, seq, p.now(), p.now());
}

/** PostHog's `LLMPromptDependency.objects.create`. */
function seedReference(
	p: Project,
	seq: number,
	parent: string,
	child: string,
	pin: { version?: number; label?: string },
): void {
	p.sql.db
		.prepare(
			"INSERT INTO prompt_references (prompt_seq, parent_name, child_name, child_version, child_label) VALUES (?, ?, ?, ?, ?)",
		)
		.run(seq, parent, child, pin.version ?? null, pin.label ?? null);
}

/** PostHog's `_make_prompt`: the latest version of a prompt, and a label on it if asked. */
function makePrompt(
	p: Project,
	name: string,
	options: { prompt?: unknown; label?: string; version?: number } = {},
) {
	const row = seed(p, { name, prompt: options.prompt ?? "content", version: options.version ?? 1 });
	if (options.label !== undefined) seedLabel(p, name, options.label, row.seq);
	return row;
}

/** A row's content, read back. */
function contentOf(p: Project, name: string, version: number): unknown {
	const row = p.sql.db
		.prepare("SELECT prompt FROM prompts WHERE name = ? AND version = ? AND deleted = 0")
		.get(name, version) as { prompt: string } | undefined;
	return row === undefined ? undefined : (JSON.parse(row.prompt) as unknown);
}

const liveCount = (p: Project, name: string) =>
	(
		p.sql.db
			.prepare("SELECT count(*) AS n FROM prompts WHERE name = ? AND deleted = 0")
			.get(name) as { n: number }
	).n;

/** PostHog's `_dependency_rows`: a prompt's recorded references, sorted. */
function dependencyRows(
	p: Project,
	parent: string,
): Array<[string, number | null, string | null, number]> {
	const rows = p.sql.db
		.prepare(
			`SELECT r.child_name, r.child_version, r.child_label, p.version FROM prompt_references r
			 JOIN prompts p ON p.seq = r.prompt_seq WHERE r.parent_name = ?`,
		)
		.all(parent) as Array<{
		child_name: string;
		child_version: number | null;
		child_label: string | null;
		version: number;
	}>;
	return rows
		.map(
			(row) =>
				[row.child_name, row.child_version, row.child_label, row.version] as [
					string,
					number | null,
					string | null,
					number,
				],
		)
		.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[3] - b[3]));
}

const prompts = (answer: Answer) => answer.body.prompts as Json[];
const create = (p: Project, body: Json) => p.call("POST", "/v0/prompts", body);
const publish = (p: Project, name: string, body: Json) =>
	p.call("PATCH", `/v0/prompts/${name}`, body);
const fetchAt = (p: Project, name: string, query = "") =>
	p.call("GET", `/v0/prompts/${name}${query}`);
const versionsOf = (p: Project, name: string, query = "") =>
	p.call("GET", `/v0/prompts/${name}/versions${query}`);
/** The SDKs' fetch, at PostHog's path: the project's token as `?token=`. */
const sdk = (p: Project, rest: string, query = "", bearer = ADMIN) =>
	p.call("GET", `${SDK}${rest}?token=${TOKEN}${query}`, undefined, bearer);

describe("TestLLMPromptAPI", () => {
	it("test_create_prompt_with_unique_name_succeeds", async () => {
		const p = promptsProject();
		const response = await create(p, {
			name: "my-prompt",
			prompt: "You are a helpful assistant.",
			version_description: "Initial version",
		});
		expect(response.status).toBe(201);
		expect(response.body.version).toBe(1);
		expect(response.body.is_latest).toBe(true);
		expect(response.body.latest_version).toBe(1);
		expect(response.body.version_count).toBe(1);
		expect(response.body.version_description).toBe("Initial version");
	});

	it("test_create_prompt_with_duplicate_active_name_fails", async () => {
		const p = promptsProject();
		seed(p, { name: "my-prompt" });
		const response = await create(p, { name: "my-prompt", prompt: "Duplicate prompt" });
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("name");
		expect(response.body.detail).toBe("A prompt with this name already exists.");
	});

	it("test_create_prompt_with_same_name_as_archived_versions_restarts_at_version_one", async () => {
		const p = promptsProject();
		seed(p, { name: "archived-prompt", version: 1, is_latest: false, deleted: true });
		seed(p, { name: "archived-prompt", version: 2, is_latest: false, deleted: true });
		const response = await create(p, { name: "archived-prompt", prompt: "New active prompt" });
		expect(response.status).toBe(201);
		expect(response.body.version).toBe(1);
		expect(response.body.latest_version).toBe(1);
	});

	it("test_create_prompt_ignores_deleted_field", async () => {
		// Refused by name here, as every read-only field is (API.md §3.3): either way, a create cannot make a deleted prompt.
		const p = promptsProject();
		const refused = await create(p, { name: "my-prompt", prompt: "Prompt content", deleted: true });
		expect(refused.status).toBe(400);
		expect(refused.body.attr).toBe("deleted");
		expect(liveCount(p, "my-prompt")).toBe(0);
		const response = await create(p, { name: "my-prompt", prompt: "Prompt content" });
		expect(response.status).toBe(201);
		expect(response.body.deleted).toBe(false);
		expect(liveCount(p, "my-prompt")).toBe(1);
	});

	it("test_create_prompt_rejects_payload_above_max_size", async () => {
		const p = promptsProject();
		const response = await create(p, {
			name: "oversized-prompt",
			prompt: "x".repeat(MAX_PROMPT_PAYLOAD_BYTES + 1),
		});
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("prompt");
		expect(response.body.detail).toContain("bytes or fewer");
	});

	it("test_retrieve_prompt_by_id_is_not_routed", async () => {
		const p = promptsProject();
		const prompt = seed(p, { name: "original-name" });
		const response = await sdk(p, `/${prompt.id}/`);
		expect(response.status).toBe(404);
	});

	it("test_update_prompt_by_id_is_not_routed", async () => {
		const p = promptsProject();
		const prompt = seed(p, { name: "my-prompt", prompt: "Original content" });
		const response = await p.call("PATCH", `${SDK}/${prompt.id}/?token=${TOKEN}`, {
			prompt: "Updated content",
			base_version: 1,
		});
		expect(response.status).toBe(404);
	});

	it("test_list_returns_only_latest_rows_for_active_version_histories", async () => {
		const p = promptsProject();
		seed(p, { name: "prompt-a", version: 1, is_latest: false, prompt: "v1" });
		seed(p, { name: "prompt-a", version: 2, is_latest: true, prompt: "v2" });
		seed(p, { name: "prompt-b", version: 1, is_latest: true, prompt: "only" });
		const response = await p.call("GET", "/v0/prompts");
		expect(response.status).toBe(200);
		const results = prompts(response);
		expect(new Set(results.map((one) => one.name))).toEqual(new Set(["prompt-a", "prompt-b"]));
		// PostHog's set of names holds with an older version listed too: one row a prompt.
		expect(results.length).toBe(2);
		const promptA = results.find((one) => one.name === "prompt-a") as Json;
		expect(promptA.version).toBe(2);
		expect(promptA.latest_version).toBe(2);
		expect(promptA.version_count).toBe(2);
		expect(promptA.prompt).toBe("v2");
		expect(promptA.prompt_size_bytes as number).toBeGreaterThan(0);
	});

	describe("test_list_content_mode", () => {
		for (const [mode, hasPrompt, hasPreview] of [
			["full", true, false],
			["preview", false, true],
			["none", false, false],
		] as const)
			it(`test_list_content_mode_${mode}`, async () => {
				const p = promptsProject();
				seed(p, { name: "content-prompt", prompt: "x".repeat(200) });
				const response = await p.call("GET", `/v0/prompts?content=${mode}`);
				expect(response.status).toBe(200);
				const prompt = prompts(response)[0] as Json;
				expect("prompt" in prompt).toBe(hasPrompt);
				expect("prompt_preview" in prompt).toBe(hasPreview);
				expect(prompt.prompt_size_bytes as number).toBeGreaterThan(0);
				if (hasPreview) expect((prompt.prompt_preview as string).length).toBeLessThanOrEqual(163);
			});
	});

	it("test_list_includes_outline_parsed_from_prompt_markdown", async () => {
		const p = promptsProject();
		seed(p, { name: "outlined", prompt: "# Role\nYou are helpful.\n## Tools\nsearch" });
		const response = await p.call("GET", "/v0/prompts");
		expect(response.status).toBe(200);
		expect((prompts(response)[0] as Json).outline).toEqual([
			{ level: 1, text: "Role" },
			{ level: 2, text: "Tools" },
		]);
	});

	it("test_list_outline_is_present_even_when_content_none", async () => {
		const p = promptsProject();
		seed(p, { name: "outlined", prompt: "# Role\n# Output" });
		const response = await p.call("GET", "/v0/prompts?content=none");
		expect(response.status).toBe(200);
		const prompt = prompts(response)[0] as Json;
		expect("prompt" in prompt).toBe(false);
		expect("prompt_preview" in prompt).toBe(false);
		expect(prompt.outline).toEqual([
			{ level: 1, text: "Role" },
			{ level: 1, text: "Output" },
		]);
	});

	it("test_list_outline_empty_for_non_markdown_prompt", async () => {
		const p = promptsProject();
		seed(p, { name: "plain", prompt: "just text, no headings" });
		const response = await p.call("GET", "/v0/prompts");
		expect(response.status).toBe(200);
		expect((prompts(response)[0] as Json).outline).toEqual([]);
	});

	it("test_list_can_order_by_prompt_size_bytes", async () => {
		const p = promptsProject();
		seed(p, { name: "small", prompt: "abc" });
		seed(p, { name: "large", prompt: "x".repeat(50) });
		const response = await p.call("GET", "/v0/prompts?order_by=-prompt_size_bytes");
		expect(response.status).toBe(200);
		expect(prompts(response).map((one) => one.name)).toEqual(["large", "small"]);
	});

	describe("test_list_filters_by_created_by_id", () => {
		for (const [name, matching, expected] of [
			["filters_to_matching_user", true, 1],
			["returns_empty_for_non_matching_user", false, 0],
		] as const)
			it(`test_list_filters_by_created_by_id_${name}`, async () => {
				const p = promptsProject();
				seed(p, { name: "my-prompt", by: "admin" });
				seed(p, { name: "other-prompt", prompt: "other", by: "tok_other" });
				const response = await p.call(
					"GET",
					`/v0/prompts?created_by=${matching ? "admin" : "tok_999999"}`,
				);
				expect(response.status).toBe(200);
				expect(response.body.count).toBe(expected);
			});
	});

	it("test_fetch_prompt_by_name_returns_latest_by_default", async () => {
		const p = promptsProject();
		const first = seed(p, { name: "test-prompt", version: 1, is_latest: false, prompt: "v1" });
		const latest = seed(p, { name: "test-prompt", version: 2, is_latest: true, prompt: "v2" });
		const response = await fetchAt(p, "test-prompt");
		expect(response.status).toBe(200);
		expect(response.body.id).toBe(latest.id);
		expect(response.body.prompt).toBe("v2");
		expect(response.body.version).toBe(2);
		expect(response.body.latest_version).toBe(2);
		expect(response.body.version_count).toBe(2);
		expect(response.body.first_version_created_at).toBe(iso(first.created_at));
		expect("created_by" in response.body).toBe(false);
	});

	it("test_fetch_prompt_by_name_includes_outline", async () => {
		const p = promptsProject();
		seed(p, { name: "outlined", prompt: "# Role\n## Tools" });
		const response = await fetchAt(p, "outlined");
		expect(response.status).toBe(200);
		expect(response.body.prompt).toBe("# Role\n## Tools");
		expect(response.body.outline).toEqual([
			{ level: 1, text: "Role" },
			{ level: 2, text: "Tools" },
		]);
	});

	describe("test_fetch_prompt_by_name_respects_content_mode", () => {
		for (const [mode, hasPrompt, hasPreview] of [
			["full", true, false],
			["preview", false, true],
			["none", false, false],
		] as const)
			it(`test_fetch_prompt_by_name_respects_content_mode_${mode}`, async () => {
				const p = promptsProject();
				seed(p, { name: "outlined", prompt: `# Role\n${"x".repeat(300)}` });
				const response = await fetchAt(p, "outlined", `?content=${mode}`);
				expect(response.status).toBe(200);
				expect("prompt" in response.body).toBe(hasPrompt);
				expect("prompt_preview" in response.body).toBe(hasPreview);
				expect(response.body.outline).toEqual([{ level: 1, text: "Role" }]);
				if (hasPreview)
					expect((response.body.prompt_preview as string).length).toBeLessThanOrEqual(163);
			});
	});

	it("test_fetch_prompt_by_name_with_explicit_version_returns_historical_version", async () => {
		const p = promptsProject();
		const first = seed(p, { name: "test-prompt", version: 1, is_latest: false, prompt: "v1" });
		seed(p, { name: "test-prompt", version: 2, is_latest: true, prompt: "v2" });
		const response = await fetchAt(p, "test-prompt", "?version=1");
		expect(response.status).toBe(200);
		expect(response.body.id).toBe(first.id);
		expect(response.body.prompt).toBe("v1");
		expect(response.body.version).toBe(1);
		expect(response.body.is_latest).toBe(false);
		expect(response.body.latest_version).toBe(2);
		expect(response.body.version_count).toBe(2);
	});

	it("test_fetch_prompt_by_name_uses_latest_cache_after_first_load", async () => {
		const p = promptsProject();
		seed(p, { name: "cached-prompt", version: 1, is_latest: true });
		p.forget();
		const first = await sdk(p, "/name/cached-prompt/");
		const second = await sdk(p, "/name/cached-prompt/");
		expect(first.status).toBe(200);
		expect(second.status).toBe(200);
		expect(p.asks("fetchPrompt")).toBe(1);
	});

	it("test_fetch_prompt_by_name_uses_version_cache_for_historical_fetches", async () => {
		const p = promptsProject();
		seed(p, { name: "cached-prompt", version: 1, is_latest: false, prompt: "v1" });
		seed(p, { name: "cached-prompt", version: 2, is_latest: true, prompt: "v2" });
		expect((await sdk(p, "/name/cached-prompt/")).status).toBe(200);
		p.forget();
		const first = await sdk(p, "/name/cached-prompt/", "&version=1");
		const second = await sdk(p, "/name/cached-prompt/", "&version=1");
		expect(first.status).toBe(200);
		expect(second.status).toBe(200);
		expect(p.asks("fetchPrompt")).toBe(1);
	});

	it("test_update_prompt_by_name_creates_new_immutable_row", async () => {
		const p = promptsProject();
		seed(p, { name: "publish-prompt", version: 1, is_latest: true, prompt: "v1" });
		const response = await publish(p, "publish-prompt", { prompt: "v2", base_version: 1 });
		expect(response.status).toBe(200);
		const rows = p.sql.db
			.prepare(
				"SELECT id, version, prompt, is_latest FROM prompts WHERE name = 'publish-prompt' ORDER BY version",
			)
			.all() as Array<{ id: string; version: number; prompt: string; is_latest: number }>;
		expect(rows.map((row) => [row.version, JSON.parse(row.prompt), row.is_latest])).toEqual([
			[1, "v1", 0],
			[2, "v2", 1],
		]);
		expect(response.body.id).toBe(rows[1]?.id);
		expect(response.body.latest_version).toBe(2);
		expect(response.body.version_count).toBe(2);
	});

	it("test_publish_persists_version_description_and_returns_it_in_version_summaries", async () => {
		const p = promptsProject();
		seed(p, { name: "publish-prompt", version: 1, is_latest: true, prompt: "v1" });
		const response = await publish(p, "publish-prompt", {
			prompt: "v2",
			base_version: 1,
			version_description: "Tightened the refusal criteria",
		});
		expect(response.status).toBe(200);
		expect(response.body.version_description).toBe("Tightened the refusal criteria");
		const resolved = await versionsOf(p, "publish-prompt");
		expect(resolved.status).toBe(200);
		expect((resolved.body.versions as Json[]).map((one) => one.version_description)).toEqual([
			"Tightened the refusal criteria",
			null,
		]);
	});

	it("test_update_prompt_by_name_returns_conflict_for_stale_base_version", async () => {
		const p = promptsProject();
		seed(p, { name: "publish-prompt", version: 1, is_latest: false, prompt: "v1" });
		seed(p, { name: "publish-prompt", version: 2, is_latest: true, prompt: "v2" });
		const response = await publish(p, "publish-prompt", { prompt: "stale", base_version: 1 });
		expect(response.status).toBe(409);
		expect((response.body.extra as Json).current_version).toBe(2);
	});

	describe("test_update_prompt_by_version_id_publishes_against_the_prompt", () => {
		for (const [name, version] of [
			["latest_version", 2],
			["historical_version", 1],
		] as const)
			it(`test_update_prompt_by_version_id_publishes_against_the_prompt_${name}`, async () => {
				const p = promptsProject();
				const rows = [
					seed(p, { name: "publish-prompt", version: 1, is_latest: false, prompt: "v1" }),
					seed(p, { name: "publish-prompt", version: 2, is_latest: true, prompt: "v2" }),
				];
				const requested = rows[version - 1] as { id: string };
				const response = await publish(p, requested.id, { prompt: "v3", base_version: 2 });
				// PATCH shares the GET's route, so an id the GET accepts has to publish rather than 404.
				expect(response.status).toBe(200);
				expect(response.body.name).toBe("publish-prompt");
				expect(response.body.version).toBe(3);
			});
	});

	it("test_update_prompt_by_name_rejects_payload_above_max_size", async () => {
		const p = promptsProject();
		seed(p, { name: "publish-prompt", version: 1, is_latest: true, prompt: "v1" });
		const response = await publish(p, "publish-prompt", {
			prompt: "x".repeat(MAX_PROMPT_PAYLOAD_BYTES + 1),
			base_version: 1,
		});
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("prompt");
		expect(response.body.detail).toContain("bytes or fewer");
	});

	it("test_update_prompt_by_name_rejects_publish_when_version_limit_reached", async () => {
		const p = promptsProject();
		seed(p, {
			name: "publish-prompt",
			version: MAX_PROMPT_VERSION,
			is_latest: true,
			prompt: "v-limit",
		});
		const response = await publish(p, "publish-prompt", {
			prompt: "v-over-limit",
			base_version: MAX_PROMPT_VERSION,
		});
		expect(response.status).toBe(400);
		expect(response.body.detail).toContain(String(MAX_PROMPT_VERSION));
		expect(liveCount(p, "publish-prompt")).toBe(1);
	});

	it("test_update_prompt_by_name_with_edits_applies_find_replace", async () => {
		const p = promptsProject();
		seed(p, {
			name: "edit-prompt",
			version: 1,
			is_latest: true,
			prompt: "You are a helpful assistant.",
		});
		const response = await publish(p, "edit-prompt", {
			edits: [{ old: "helpful assistant", new: "expert coding assistant" }],
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(response.body.version).toBe(2);
		expect(contentOf(p, "edit-prompt", 2)).toBe("You are a expert coding assistant.");
	});

	it("test_update_prompt_by_name_with_multiple_edits_applies_sequentially", async () => {
		const p = promptsProject();
		seed(p, {
			name: "multi-edit",
			version: 1,
			is_latest: true,
			prompt: "Hello world. Goodbye world.",
		});
		const response = await publish(p, "multi-edit", {
			edits: [
				{ old: "Hello world", new: "Hi there" },
				{ old: "Goodbye world", new: "See you later" },
			],
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(contentOf(p, "multi-edit", 2)).toBe("Hi there. See you later.");
	});

	describe("test_update_prompt_by_name_with_edits_rejects_bad_edit", () => {
		for (const [name, prompt, edits, detail, index] of [
			[
				"old_not_found",
				"Hello world.",
				[{ old: "nonexistent text", new: "replacement" }],
				"not found",
				0,
			],
			["ambiguous_match", "foo bar foo", [{ old: "foo", new: "baz" }], "matches 2 times", 0],
		] as const)
			it(`test_update_prompt_by_name_with_edits_rejects_bad_edit_${name}`, async () => {
				const p = promptsProject();
				seed(p, { name: "edit-error", version: 1, is_latest: true, prompt });
				const response = await publish(p, "edit-error", { edits, base_version: 1 });
				expect(response.status).toBe(400);
				expect(response.body.detail).toContain(detail);
				expect((response.body.extra as Json).edit_index).toBe(index);
			});
	});

	describe("test_update_prompt_by_name_rejects_invalid_prompt_edits_combo", () => {
		for (const [name, data] of [
			["both_provided", { prompt: "v2", edits: [{ old: "v1", new: "v2" }], base_version: 1 }],
			["neither_provided", { base_version: 1 }],
		] as const)
			it(`test_update_prompt_by_name_rejects_invalid_prompt_edits_combo_${name}`, async () => {
				const p = promptsProject();
				seed(p, { name: "combo-edit", version: 1, is_latest: true, prompt: "v1" });
				const response = await publish(p, "combo-edit", data);
				expect(response.status).toBe(400);
			});
	});

	it("test_update_prompt_by_name_with_edits_rejects_oversized_result", async () => {
		const p = promptsProject();
		seed(p, { name: "size-edit", version: 1, is_latest: true, prompt: "small" });
		const response = await publish(p, "size-edit", {
			edits: [{ old: "small", new: "x".repeat(MAX_PROMPT_PAYLOAD_BYTES + 1) }],
			base_version: 1,
		});
		expect(response.status).toBe(400);
		expect(response.body.detail).toContain("size limit");
	});

	it("test_update_prompt_by_name_with_edits_on_json_prompt", async () => {
		const p = promptsProject();
		seed(p, {
			name: "json-edit",
			version: 1,
			is_latest: true,
			prompt: { system: "You are helpful.", temperature: 0.7 },
		});
		const response = await publish(p, "json-edit", {
			edits: [{ old: "You are helpful.", new: "You are an expert." }],
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(contentOf(p, "json-edit", 2)).toEqual({
			system: "You are an expert.",
			temperature: 0.7,
		});
	});

	it("test_update_prompt_by_name_forbidden_for_personal_api_key_auth", async () => {
		const p = promptsProject();
		seed(p, { name: "publish-prompt", version: 1, is_latest: true, prompt: "v1" });
		const reader = await p.issue(["llm_prompt:read"]);
		const read = await p.call("GET", "/v0/prompts/publish-prompt", undefined, reader);
		const write = await p.call(
			"PATCH",
			"/v0/prompts/publish-prompt",
			{ prompt: "v2", base_version: 1 },
			reader,
		);
		expect(read.status).toBe(200);
		expect(write.status).toBe(403);
	});

	it("test_resolve_prompt_by_name_returns_selected_prompt_and_versions", async () => {
		const p = promptsProject();
		const historical = seed(p, {
			name: "versions-prompt",
			version: 1,
			is_latest: false,
			prompt: "v1",
		});
		const latest = seed(p, { name: "versions-prompt", version: 2, is_latest: true, prompt: "v2" });
		const response = await versionsOf(p, "versions-prompt", "?version=1");
		expect(response.status).toBe(200);
		const prompt = response.body.prompt as Json;
		const versions = response.body.versions as Json[];
		expect(prompt.id).toBe(historical.id);
		expect(prompt.version).toBe(1);
		expect(prompt.latest_version).toBe(2);
		expect(versions.map((one) => one.version)).toEqual([2, 1]);
		expect(versions[0]?.id).toBe(latest.id);
		expect(versions[0]?.is_latest).toBe(true);
		expect(response.body.has_more).toBe(false);
	});

	it("test_resolve_prompt_by_name_supports_paged_versions_with_has_more", async () => {
		const p = promptsProject();
		for (let version = 1; version <= 3; version++)
			seed(p, { name: "paged-prompt", version, prompt: `v${version}`, is_latest: version === 3 });
		const response = await versionsOf(p, "paged-prompt", "?limit=2");
		expect(response.status).toBe(200);
		expect((response.body.versions as Json[]).map((one) => one.version)).toEqual([3, 2]);
		expect(response.body.has_more).toBe(true);
	});

	it("test_resolve_prompt_by_name_keeps_versions_page_order_and_limit_for_old_selected_version", async () => {
		const p = promptsProject();
		let selected: { id: string } | null = null;
		for (let version = 1; version <= 4; version++) {
			const row = seed(p, {
				name: "paged-prompt",
				version,
				prompt: `v${version}`,
				is_latest: version === 4,
			});
			if (version === 1) selected = row;
		}
		const response = await versionsOf(p, "paged-prompt", "?version=1&limit=2");
		expect(response.status).toBe(200);
		expect((response.body.prompt as Json).version).toBe(1);
		expect((response.body.prompt as Json).id).toBe(selected?.id);
		expect((response.body.versions as Json[]).map((one) => one.version)).toEqual([4, 3]);
		expect(response.body.has_more).toBe(true);
	});

	it("test_resolve_prompt_by_name_supports_before_version_cursor", async () => {
		const p = promptsProject();
		for (let version = 1; version <= 3; version++)
			seed(p, { name: "paged-prompt", version, prompt: `v${version}`, is_latest: version === 3 });
		const response = await versionsOf(p, "paged-prompt", "?before_version=2&limit=2");
		expect(response.status).toBe(200);
		expect((response.body.versions as Json[]).map((one) => one.version)).toEqual([1]);
		expect(response.body.has_more).toBe(false);
	});

	it("test_resolve_prompt_by_name_rejects_offset_with_before_version", async () => {
		const p = promptsProject();
		seed(p, { name: "paged-prompt", version: 1, prompt: "v1", is_latest: true });
		const response = await versionsOf(p, "paged-prompt", "?offset=0&before_version=1");
		expect(response.status).toBe(400);
		expect(response.body.detail).toContain("offset or before_version");
	});

	it("test_archive_endpoint_archives_all_active_versions_for_name", async () => {
		const p = promptsProject();
		seed(p, { name: "archive-prompt", version: 1, is_latest: false, prompt: "v1" });
		seed(p, { name: "archive-prompt", version: 2, is_latest: true, prompt: "v2" });
		const response = await p.call("POST", "/v0/prompts/archive-prompt/archive");
		expect(response.status).toBe(204);
		expect(liveCount(p, "archive-prompt")).toBe(0);
		const recreated = await create(p, { name: "archive-prompt", prompt: "fresh" });
		expect(recreated.status).toBe(201);
		expect(recreated.body.version).toBe(1);
	});

	it("test_archive_endpoint_invalidates_latest_and_version_fetches", async () => {
		const p = promptsProject();
		seed(p, { name: "archive-prompt", version: 1, is_latest: false, prompt: "v1" });
		seed(p, { name: "archive-prompt", version: 2, is_latest: true, prompt: "v2" });
		expect((await sdk(p, "/name/archive-prompt/")).status).toBe(200);
		expect((await sdk(p, "/name/archive-prompt/", "&version=1")).status).toBe(200);
		expect((await p.call("POST", "/v0/prompts/archive-prompt/archive")).status).toBe(204);
		expect((await sdk(p, "/name/archive-prompt/")).status).toBe(404);
		expect((await sdk(p, "/name/archive-prompt/", "&version=1")).status).toBe(404);
	});

	it("test_archive_endpoint_batches_version_cache_invalidation_when_many_versions_exist", async () => {
		// PostHog drops 100 versions' entries at once and queues the rest; here one change drops them all.
		const p = promptsProject();
		for (let version = 1; version <= 105; version++)
			seed(p, {
				name: "archive-prompt",
				version,
				is_latest: version === 105,
				prompt: `v${version}`,
			});
		for (const query of ["&version=1", "&version=101", ""])
			expect((await sdk(p, "/name/archive-prompt/", query)).status).toBe(200);
		expect((await p.call("POST", "/v0/prompts/archive-prompt/archive")).status).toBe(204);
		for (const query of ["&version=1", "&version=101", ""])
			expect((await sdk(p, "/name/archive-prompt/", query)).status).toBe(404);
	});

	it("test_resolve_prompt_by_name_supports_explicit_version_for_session_auth", async () => {
		const p = promptsProject();
		const historical = seed(p, {
			name: "resolve-prompt",
			version: 1,
			is_latest: false,
			prompt: "v1",
		});
		seed(p, { name: "resolve-prompt", version: 2, is_latest: true, prompt: "v2" });
		const response = await versionsOf(p, "resolve-prompt", "?version=1");
		expect(response.status).toBe(200);
		expect((response.body.prompt as Json).id).toBe(historical.id);
		expect((response.body.prompt as Json).version).toBe(1);
		expect("created_by" in (response.body.prompt as Json)).toBe(true);
	});

	it("test_resolve_prompt_by_name_supports_exact_version_id_for_session_auth", async () => {
		const p = promptsProject();
		const historical = seed(p, {
			name: "resolve-prompt",
			version: 1,
			is_latest: false,
			prompt: "v1",
		});
		seed(p, { name: "resolve-prompt", version: 2, is_latest: true, prompt: "v2" });
		const response = await versionsOf(
			p,
			"resolve-prompt",
			`?version=1&version_id=${historical.id}`,
		);
		expect(response.status).toBe(200);
		expect((response.body.prompt as Json).id).toBe(historical.id);
		expect((response.body.prompt as Json).version).toBe(1);
	});

	it("test_resolve_prompt_by_name_returns_404_for_archived_version_id_after_name_reuse", async () => {
		const p = promptsProject();
		const historical = seed(p, {
			name: "resolve-prompt",
			version: 1,
			is_latest: true,
			prompt: "old",
		});
		p.sql.db
			.prepare(
				"UPDATE prompts SET deleted = 1, is_latest = 0 WHERE name = 'resolve-prompt' AND deleted = 0",
			)
			.run();
		seed(p, { name: "resolve-prompt", version: 1, is_latest: true, prompt: "new" });
		const response = await versionsOf(
			p,
			"resolve-prompt",
			`?version=1&version_id=${historical.id}`,
		);
		expect(response.status).toBe(404);
	});

	it("test_resolve_prompt_by_name_allowed_for_personal_api_key_auth", async () => {
		const p = promptsProject();
		seed(p, { name: "test-prompt" });
		const reader = await p.issue(["llm_prompt:read"]);
		const response = await p.call("GET", "/v0/prompts/test-prompt/versions", undefined, reader);
		expect(response.status).toBe(200);
	});

	it("test_fetch_prompt_by_name_not_found", async () => {
		const p = promptsProject();
		const response = await fetchAt(p, "non-existent");
		expect(response.status).toBe(404);
		const detail = response.body.detail as string;
		expect(detail).toContain("non-existent");
		// The 404 has to name a recovery path for a caller that guessed the name.
		expect(detail.toLowerCase()).toContain("list the project's prompts");
	});

	it("test_fetch_prompt_at_unknown_version_points_at_the_version_not_the_name", async () => {
		const p = promptsProject();
		seed(p, { name: "my-prompt", version: 1, is_latest: true });
		const response = await fetchAt(p, "my-prompt", "?version=7");
		expect(response.status).toBe(404);
		const detail = response.body.detail as string;
		expect(detail).toContain("version 7");
		expect(detail.toLowerCase()).not.toContain("list the project's prompts");
	});

	describe("test_fetch_prompt_by_version_id_resolves_to_the_prompt", () => {
		for (const [name, version] of [
			["latest_version", 2],
			["historical_version", 1],
		] as const)
			it(`test_fetch_prompt_by_version_id_resolves_to_the_prompt_${name}`, async () => {
				const p = promptsProject();
				const rows = [
					seed(p, { name: "by-id", version: 1, is_latest: false, prompt: "v1" }),
					seed(p, { name: "by-id", version: 2, is_latest: true, prompt: "v2" }),
				];
				const response = await fetchAt(p, (rows[version - 1] as { id: string }).id);
				expect(response.status).toBe(200);
				// The id identifies the prompt, not the version, so the route still answers with the latest.
				expect(response.body.name).toBe("by-id");
				expect(response.body.version).toBe(2);
			});
	});

	it("test_fetch_prompt_by_unknown_version_id_is_not_found", async () => {
		const p = promptsProject();
		seed(p, { name: "by-id" });
		const response = await fetchAt(p, "019f5632-6df1-0000-5093-46d18b1bc987");
		expect(response.status).toBe(404);
	});

	it("test_fetch_prompt_named_like_a_uuid_wins_over_the_id_lookup", async () => {
		const p = promptsProject();
		const other = seed(p, { name: "other", prompt: "other content" });
		seed(p, { name: other.id, prompt: "named like a uuid" });
		const response = await fetchAt(p, other.id);
		expect(response.status).toBe(200);
		expect(response.body.prompt).toBe("named like a uuid");
	});

	it("test_fetch_prompt_by_version_id_from_another_team_is_not_found", async () => {
		const p = promptsProject();
		const other = promptsProject({ id: "other", token: "phc_other" });
		const otherPrompt = seed(other, { name: "other-team-prompt", prompt: "Content" });
		const response = await fetchAt(p, otherPrompt.id);
		expect(response.status).toBe(404);
	});

	it("test_fetch_prompt_by_name_other_team_not_accessible", async () => {
		const p = promptsProject();
		const other = promptsProject({ id: "other", token: "phc_other" });
		seed(other, { name: "other-team-prompt", prompt: "Content" });
		const response = await fetchAt(p, "other-team-prompt");
		expect(response.status).toBe(404);
	});

	it("test_create_prompt_with_reserved_name_new_fails", async () => {
		const p = promptsProject();
		const response = await create(p, { name: "new", prompt: "Content" });
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("name");
		expect(response.body.detail).toContain("'new' is a reserved name");
	});

	it("test_create_prompt_with_invalid_name_fails", async () => {
		const p = promptsProject();
		const response = await create(p, { name: "invalid name with spaces", prompt: "Content" });
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("name");
		expect(response.body.detail).toContain(
			"Only letters, numbers, hyphens (-) and underscores (_) are allowed",
		);
	});

	it("test_get_by_name_patch_uses_write_scope", () => {
		const at = (method: string) =>
			OPERATIONS.find((one) => one.path === "/v0/prompts/{name}" && one.method === method)?.needs;
		expect(at("PATCH")).toBe("llm_prompt:write");
		expect(at("GET")).toBe("llm_prompt:read");
	});

	it("test_duplicate_prompt_creates_new_prompt_with_latest_content", async () => {
		const p = promptsProject();
		seed(p, { name: "original", version: 1, is_latest: false, prompt: "v1" });
		seed(p, {
			name: "original",
			version: 2,
			is_latest: true,
			prompt: "v2-latest",
			config: { model: "gpt-4o" },
		});
		const response = await p.call("POST", "/v0/prompts/original/duplicate", {
			new_name: "copy-of-original",
		});
		expect(response.status).toBe(201);
		expect(response.body.name).toBe("copy-of-original");
		expect(response.body.prompt).toBe("v2-latest");
		expect(response.body.config).toEqual({ model: "gpt-4o" });
		expect(response.body.version).toBe(1);
		expect(response.body.is_latest).toBe(true);
		expect(response.body.latest_version).toBe(1);
		expect(response.body.version_count).toBe(1);
	});

	it("test_duplicate_prompt_returns_404_for_nonexistent_source", async () => {
		const p = promptsProject();
		const response = await p.call("POST", "/v0/prompts/nonexistent/duplicate", {
			new_name: "copy",
		});
		expect(response.status).toBe(404);
	});

	it("test_duplicate_prompt_returns_400_when_target_name_already_exists", async () => {
		const p = promptsProject();
		seed(p, { name: "original", version: 1, is_latest: true, prompt: "content" });
		seed(p, { name: "taken-name", version: 1, is_latest: true, prompt: "other" });
		const response = await p.call("POST", "/v0/prompts/original/duplicate", {
			new_name: "taken-name",
		});
		expect(response.status).toBe(400);
		expect(response.body.detail).toContain("already exists");
	});

	it("test_duplicate_prompt_rejects_invalid_new_name", async () => {
		const p = promptsProject();
		seed(p, { name: "original", version: 1, is_latest: true, prompt: "content" });
		const response = await p.call("POST", "/v0/prompts/original/duplicate", {
			new_name: "invalid name with spaces",
		});
		expect(response.status).toBe(400);
	});

	it("test_duplicate_prompt_does_not_affect_source_prompt", async () => {
		const p = promptsProject();
		seed(p, { name: "original", version: 1, is_latest: true, prompt: "content" });
		const response = await p.call("POST", "/v0/prompts/original/duplicate", { new_name: "copy" });
		expect(response.status).toBe(201);
		const source = p.sql.db
			.prepare("SELECT is_latest, prompt FROM prompts WHERE name = 'original' AND deleted = 0")
			.get() as { is_latest: number; prompt: string };
		expect(source.is_latest).toBe(1);
		expect(JSON.parse(source.prompt)).toBe("content");
	});

	it("test_duplicate_prompt_allows_reuse_of_archived_name", async () => {
		const p = promptsProject();
		seed(p, { name: "original", version: 1, is_latest: true, prompt: "content" });
		seed(p, { name: "archived-name", version: 1, is_latest: false, deleted: true });
		const response = await p.call("POST", "/v0/prompts/original/duplicate", {
			new_name: "archived-name",
		});
		expect(response.status).toBe(201);
		expect(response.body.name).toBe("archived-name");
		expect(response.body.version).toBe(1);
	});
});

describe("TestLLMPromptConfigAPI", () => {
	it("test_create_prompt_with_config_persists_it_and_fetch_returns_it", async () => {
		const p = promptsProject();
		const response = await create(p, {
			name: "with-config",
			prompt: "content",
			config: { model: "gpt-4o", temperature: 0 },
		});
		expect(response.status).toBe(201);
		expect(response.body.config).toEqual({ model: "gpt-4o", temperature: 0 });
		const fetched = await fetchAt(p, "with-config");
		expect(fetched.status).toBe(200);
		expect(fetched.body.config).toEqual({ model: "gpt-4o", temperature: 0 });
	});

	describe("test_fetch_prompt_by_name_content_mode_controls_config", () => {
		for (const [mode, hasConfig] of [
			["full", true],
			["preview", false],
			["none", false],
		] as const)
			it(`test_fetch_prompt_by_name_content_mode_controls_config_${mode}`, async () => {
				const p = promptsProject();
				seed(p, { name: "config-prompt", config: { model: "gpt-4o" } });
				const response = await fetchAt(p, "config-prompt", `?content=${mode}`);
				expect(response.status).toBe(200);
				expect("config" in response.body).toBe(hasConfig);
				if (hasConfig) expect(response.body.config).toEqual({ model: "gpt-4o" });
			});
	});

	describe("test_publish_without_config_key_carries_config_forward", () => {
		for (const [name, payload] of [
			["full_prompt", { prompt: "v2" }],
			["edits", { edits: [{ old: "v1", new: "v2" }] }],
		] as const)
			it(`test_publish_without_config_key_carries_config_forward_${name}`, async () => {
				const p = promptsProject();
				seed(p, { name: "carry-prompt", prompt: "v1", config: { temperature: 0.7 } });
				const response = await publish(p, "carry-prompt", { ...payload, base_version: 1 });
				expect(response.status).toBe(200);
				expect(response.body.config).toEqual({ temperature: 0.7 });
				expect((await fetchAt(p, "carry-prompt", "?version=2")).body.config).toEqual({
					temperature: 0.7,
				});
				expect(contentOf(p, "carry-prompt", 2)).toBe("v2");
			});
	});

	it("test_publish_with_null_config_clears_it", async () => {
		const p = promptsProject();
		seed(p, { name: "clear-prompt", prompt: "v1", config: { temperature: 0.7 } });
		const response = await publish(p, "clear-prompt", {
			prompt: "v2",
			config: null,
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(response.body.config).toBeNull();
		expect((await fetchAt(p, "clear-prompt", "?version=2")).body.config).toBeNull();
	});

	it("test_config_only_publish_creates_version_with_prompt_carried_forward", async () => {
		const p = promptsProject();
		seed(p, { name: "config-only", prompt: "unchanged", config: { temperature: 0.2 } });
		const response = await publish(p, "config-only", {
			config: { temperature: 0.9 },
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(response.body.version).toBe(2);
		expect(response.body.config).toEqual({ temperature: 0.9 });
		expect(contentOf(p, "config-only", 2)).toBe("unchanged");
		expect(response.body.is_latest).toBe(true);
	});

	it("test_publish_rejects_non_object_config", async () => {
		const p = promptsProject();
		seed(p, { name: "bad-config", prompt: "v1" });
		const response = await publish(p, "bad-config", {
			prompt: "v2",
			config: "gpt-4o",
			base_version: 1,
		});
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("config");
		expect(liveCount(p, "bad-config")).toBe(1);
	});

	it("test_create_rejects_non_object_config", async () => {
		const p = promptsProject();
		const response = await create(p, { name: "bad-config", prompt: "content", config: ["gpt-4o"] });
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("config");
	});
});

describe("TestLLMPromptConfigValidationNoDB", () => {
	/** A publish's body, checked as PostHog's `LLMPromptPublishSerializer` checks it. */
	const published = async (body: Json) => {
		const p = promptsProject();
		seed(p, { name: "checked", prompt: "v1" });
		return publish(p, "checked", body);
	};

	describe("test_rejects_invalid_config", () => {
		for (const [name, bad] of [
			["string", "gpt-4o"],
			["array", ["gpt-4o"]],
			["number", 42],
			["oversized_object", { x: "a".repeat(MAX_PROMPT_PAYLOAD_BYTES + 1) }],
		] as const)
			it(`test_rejects_invalid_config_${name}`, async () => {
				const response = await published({ prompt: "v2", config: bad, base_version: 1 });
				expect(response.status).toBe(400);
				expect(response.body.attr).toBe("config");
				// The error must talk about config, not "Prompt payload": the size check is shared.
				expect(response.body.detail as string).toMatch(/^Config/);
			});
	});

	describe("test_accepts_object_or_null_config", () => {
		for (const [name, good] of [
			["object", { model: "gpt-4o", tools: [{ name: "search" }] }],
			["null", null],
		] as const)
			it(`test_accepts_object_or_null_config_${name}`, async () => {
				const response = await published({ prompt: "v2", config: good, base_version: 1 });
				expect(response.status, JSON.stringify(response.body)).toBe(200);
			});
	});

	it("test_config_only_publish_payload_is_valid", async () => {
		const response = await published({ config: { temperature: 0.5 }, base_version: 1 });
		expect(response.status, JSON.stringify(response.body)).toBe(200);
	});

	it("test_payload_without_prompt_edits_or_config_is_rejected", async () => {
		const response = await published({ base_version: 1 });
		expect(response.status).toBe(400);
	});
});

describe("TestLLMPromptDuplicateSerializerValidationNoDB", () => {
	const duplicated = async (newName: string) => {
		const p = promptsProject();
		seed(p, { name: "original" });
		return p.call("POST", "/v0/prompts/original/duplicate", { new_name: newName });
	};

	describe("test_rejects_invalid_new_name", () => {
		for (const [name, bad] of [
			["spaces", "invalid name with spaces"],
			["slash", "has/slash"],
			["dot", "has.dot"],
			["reserved_new", "new"],
			["reserved_new_upper", "NEW"],
		] as const)
			it(`test_rejects_invalid_new_name_${name}`, async () => {
				const response = await duplicated(bad);
				expect(response.status).toBe(400);
				expect(response.body.attr).toBe("new_name");
			});
	});

	it("test_accepts_valid_new_name", async () => {
		const response = await duplicated("a-valid_name1");
		expect(response.status, JSON.stringify(response.body)).toBe(201);
	});
});

describe("TestLLMPromptListQuerySerializerValidationNoDB", () => {
	it("test_rejects_unknown_order_by", async () => {
		const p = promptsProject();
		const response = await p.call("GET", "/v0/prompts?order_by=prompt");
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("order_by");
	});

	it("test_rejects_invalid_label", async () => {
		const p = promptsProject();
		const response = await p.call("GET", "/v0/prompts?label=latest");
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("label");
	});
});

describe("TestLLMPromptLabelsAPI", () => {
	const labelUrl = (prompt: string, label: string) => `/v0/prompts/${prompt}/labels/${label}`;
	const setLabel = (p: Project, prompt: string, label: string, version: number) =>
		p.call("PUT", labelUrl(prompt, label), { version });
	const labelsByVersion = async (p: Project, prompt: string) => {
		const response = await versionsOf(p, prompt);
		expect(response.status).toBe(200);
		return Object.fromEntries(
			(response.body.versions as Json[]).map((one) => [one.version as number, one.labels]),
		);
	};

	it("test_set_label_creates_pointer_and_exposes_it_on_versions", async () => {
		const p = promptsProject();
		seed(p, { version: 1, is_latest: false });
		seed(p, { version: 2 });
		const response = await setLabel(p, "my-prompt", "production", 1);
		expect(response.status).toBe(201);
		expect(response.body.name).toBe("production");
		expect(response.body.prompt_name).toBe("my-prompt");
		expect(response.body.version).toBe(1);
		expect(await labelsByVersion(p, "my-prompt")).toEqual({ 1: ["production"], 2: [] });
	});

	it("test_set_label_moves_existing_label_instead_of_duplicating", async () => {
		const p = promptsProject();
		seed(p, { version: 1, is_latest: false });
		seed(p, { version: 2 });
		expect((await setLabel(p, "my-prompt", "production", 1)).status).toBe(201);
		const response = await setLabel(p, "my-prompt", "production", 2);
		expect(response.status).toBe(200);
		expect(response.body.version).toBe(2);
		expect(await labelsByVersion(p, "my-prompt")).toEqual({ 1: [], 2: ["production"] });
		expect(
			(p.sql.db.prepare("SELECT count(*) AS n FROM prompt_labels").get() as { n: number }).n,
		).toBe(1);
	});

	it("test_version_can_hold_multiple_labels", async () => {
		const p = promptsProject();
		seed(p, { version: 1 });
		expect((await setLabel(p, "my-prompt", "production", 1)).status).toBe(201);
		expect((await setLabel(p, "my-prompt", "staging", 1)).status).toBe(201);
		expect(await labelsByVersion(p, "my-prompt")).toEqual({ 1: ["production", "staging"] });
	});

	it("test_set_label_unknown_version_returns_404", async () => {
		const p = promptsProject();
		seed(p, { version: 1 });
		const response = await setLabel(p, "my-prompt", "production", 7);
		expect(response.status).toBe(404);
	});

	it("test_set_label_rejects_invalid_name", async () => {
		const p = promptsProject();
		seed(p, { version: 1 });
		const response = await setLabel(p, "my-prompt", "latest", 1);
		expect(response.status).toBe(400);
	});

	it("test_set_label_limit_blocks_creates_but_not_moves", async () => {
		// PostHog lowers the limit to 1 for its test; here the real 50 are made.
		const p = promptsProject();
		seed(p, { version: 1, is_latest: false });
		seed(p, { version: 2 });
		for (let i = 0; i < 50; i++)
			expect((await setLabel(p, "my-prompt", `label-${i}`, 1)).status).toBe(201);
		expect((await setLabel(p, "my-prompt", "staging", 1)).status).toBe(400);
		expect((await setLabel(p, "my-prompt", "label-0", 2)).status).toBe(200);
	});

	it("test_delete_label_removes_pointer", async () => {
		const p = promptsProject();
		seed(p, { version: 1 });
		expect((await setLabel(p, "my-prompt", "production", 1)).status).toBe(201);
		const response = await p.call("DELETE", labelUrl("my-prompt", "production"));
		expect(response.status).toBe(204);
		expect(await labelsByVersion(p, "my-prompt")).toEqual({ 1: [] });
		const again = await p.call("DELETE", labelUrl("my-prompt", "production"));
		expect(again.status).toBe(404);
	});

	it("test_resolve_returns_all_labels_including_versions_beyond_loaded_page", async () => {
		const p = promptsProject();
		seed(p, { version: 1, is_latest: false });
		seed(p, { version: 2, is_latest: false });
		seed(p, { version: 3 });
		expect((await setLabel(p, "my-prompt", "production", 1)).status).toBe(201);
		const response = await versionsOf(p, "my-prompt", "?limit=1");
		expect(response.status).toBe(200);
		expect((response.body.versions as Json[]).map((one) => one.version)).toEqual([3]);
		expect((response.body.labels as Json[]).map((one) => [one.name, one.version])).toEqual([
			["production", 1],
		]);
	});

	it("test_list_all_labels_includes_labels_on_non_latest_versions_in_one_query", async () => {
		const p = promptsProject();
		seed(p, { name: "prompt-a", version: 1, is_latest: false });
		seed(p, { name: "prompt-a", version: 2 });
		seed(p, { name: "prompt-b", version: 1 });
		expect((await setLabel(p, "prompt-a", "production", 1)).status).toBe(201);
		expect((await setLabel(p, "prompt-b", "staging", 1)).status).toBe(201);
		const response = await p.call("GET", "/v0/prompts");
		expect(response.status).toBe(200);
		expect(Object.fromEntries(prompts(response).map((one) => [one.name, one.all_labels]))).toEqual({
			"prompt-a": [{ name: "production", version: 1 }],
			"prompt-b": [{ name: "staging", version: 1 }],
		});
	});

	it("test_list_with_label_returns_labeled_versions_and_omits_unlabeled_prompts", async () => {
		const p = promptsProject();
		seed(p, { name: "prompt-a", version: 1, is_latest: false });
		seed(p, { name: "prompt-a", version: 2 });
		seed(p, { name: "prompt-b", version: 1 });
		seed(p, { name: "prompt-c", version: 1 });
		expect((await setLabel(p, "prompt-a", "production", 1)).status).toBe(201);
		expect((await setLabel(p, "prompt-b", "production", 1)).status).toBe(201);
		expect((await setLabel(p, "prompt-c", "staging", 1)).status).toBe(201);
		const response = await p.call("GET", "/v0/prompts?label=production&order_by=name");
		expect(response.status).toBe(200);
		const results = prompts(response);
		expect(results.map((one) => [one.name, one.version])).toEqual([
			["prompt-a", 1],
			["prompt-b", 1],
		]);
		// The labeled row keeps its version-history metadata even though it is not latest.
		expect(results[0]?.is_latest).toBe(false);
		expect(results[0]?.latest_version).toBe(2);
		expect(results[0]?.prompt).toBe("Prompt content");
	});

	it("test_archive_prompt_deletes_its_labels", async () => {
		const p = promptsProject();
		seed(p, { version: 1 });
		expect((await setLabel(p, "my-prompt", "production", 1)).status).toBe(201);
		const response = await p.call("POST", "/v0/prompts/my-prompt/archive");
		expect(response.status).toBe(204);
		expect(
			(p.sql.db.prepare("SELECT count(*) AS n FROM prompt_labels").get() as { n: number }).n,
		).toBe(0);
	});

	const fetchByLabel = (p: Project, prompt: string, label: string) =>
		sdk(p, `/name/${prompt}/`, `&label=${label}`);

	it("test_fetch_by_label_returns_resolved_version_and_survives_label_move", async () => {
		const p = promptsProject();
		seed(p, { version: 1, is_latest: false, prompt: "v1 content" });
		seed(p, { version: 2, prompt: "v2 content" });
		expect((await setLabel(p, "my-prompt", "production", 1)).status).toBe(201);
		const first = await fetchByLabel(p, "my-prompt", "production");
		expect(first.status).toBe(200);
		expect(first.body.version).toBe(1);
		expect(first.body.prompt).toBe("v1 content");
		expect(first.body.label).toBe("production");
		// The move must drop the location's answer the first fetch kept: a stale one here means promoting does nothing.
		expect((await setLabel(p, "my-prompt", "production", 2)).status).toBe(200);
		const second = await fetchByLabel(p, "my-prompt", "production");
		expect(second.status).toBe(200);
		expect(second.body.version).toBe(2);
		expect(second.body.prompt).toBe("v2 content");
	});

	it("test_fetch_by_label_after_cached_miss_sees_newly_created_label", async () => {
		const p = promptsProject();
		seed(p, { version: 1 });
		// This 404 is kept by the location; making the label must drop it.
		expect((await fetchByLabel(p, "my-prompt", "production")).status).toBe(404);
		expect((await setLabel(p, "my-prompt", "production", 1)).status).toBe(201);
		const response = await fetchByLabel(p, "my-prompt", "production");
		expect(response.status).toBe(200);
		expect(response.body.version).toBe(1);
	});

	it("test_fetch_rejects_invalid_label_params", async () => {
		const p = promptsProject();
		seed(p, { version: 1 });
		await setLabel(p, "my-prompt", "production", 1);
		for (const answer of [
			await fetchAt(p, "my-prompt", "?label=production&version=1"),
			await sdk(p, "/name/my-prompt/", "&label=production&version=1"),
		])
			expect(answer.status).toBe(400);
		// An invalid name is refused before anything is asked, rather than a confusing 404.
		for (const answer of [
			await fetchAt(p, "my-prompt", "?label=Production"),
			await fetchByLabel(p, "my-prompt", "Production"),
		])
			expect(answer.status).toBe(400);
	});

	it("test_fetch_by_label_404s_after_label_delete_and_prompt_archive", async () => {
		const p = promptsProject();
		seed(p, { version: 1 });
		expect((await setLabel(p, "my-prompt", "production", 1)).status).toBe(201);
		expect((await fetchByLabel(p, "my-prompt", "production")).status).toBe(200);
		expect((await p.call("DELETE", labelUrl("my-prompt", "production"))).status).toBe(204);
		expect((await fetchByLabel(p, "my-prompt", "production")).status).toBe(404);
		expect((await setLabel(p, "my-prompt", "production", 1)).status).toBe(201);
		expect((await fetchByLabel(p, "my-prompt", "production")).status).toBe(200);
		// Archive removes labels too: the location's answers must go with them.
		expect((await p.call("POST", "/v0/prompts/my-prompt/archive")).status).toBe(204);
		expect((await fetchByLabel(p, "my-prompt", "production")).status).toBe(404);
	});

	it("test_label_writes_forbidden_for_read_only_personal_api_key", async () => {
		const p = promptsProject();
		seed(p, { version: 1 });
		const reader = await p.issue(["llm_prompt:read"]);
		const put = await p.call("PUT", labelUrl("my-prompt", "production"), { version: 1 }, reader);
		const deleted = await p.call("DELETE", labelUrl("my-prompt", "production"), undefined, reader);
		expect(put.status).toBe(403);
		expect(deleted.status).toBe(403);
	});

	it("test_label_writes_allowed_for_write_scoped_personal_api_key", async () => {
		const p = promptsProject();
		seed(p, { version: 1 });
		const writer = await p.issue(["llm_prompt:write"]);
		const put = await p.call("PUT", labelUrl("my-prompt", "production"), { version: 1 }, writer);
		const deleted = await p.call("DELETE", labelUrl("my-prompt", "production"), undefined, writer);
		expect(put.status).toBe(201);
		expect(deleted.status).toBe(204);
	});
});

describe("TestLLMPromptLabelNameValidationNoDB", () => {
	describe("test_rejects_invalid_label_name", () => {
		for (const [name, bad] of [
			["uppercase", "Production"],
			["reserved_latest", "latest"],
			["reserved_latest_upper", "LATEST"],
			["numeric", "3"],
			["numeric_long", "42"],
			["space", "my label"],
			["slash", "prod/eu"],
			["leading_dash", "-prod"],
			["trailing_dot", "prod."],
			["empty", ""],
			["too_long", "a".repeat(129)],
			["non_ascii", "café"],
		] as const)
			it(`test_rejects_invalid_label_name_${name}`, () => {
				expect(() => labelName(bad)).toThrow();
			});
	});

	describe("test_accepts_valid_label_name", () => {
		for (const [name, good] of [
			["word", "production"],
			["single_char", "a"],
			["digit_mix", "v2.rollout"],
			["dashes", "staging-eu"],
			["underscore", "tenant_b"],
			["max_length", "a".repeat(128)],
		] as const)
			it(`test_accepts_valid_label_name_${name}`, () => {
				expect(labelName(good)).toBe(good);
			});
	});
});

describe("TestLLMPromptDependenciesAPI", () => {
	it("test_create_records_references", async () => {
		const p = promptsProject();
		makePrompt(p, "guardrails", { label: "production" });
		makePrompt(p, "tone", { version: 3 });
		const response = await create(p, {
			name: "agent",
			prompt:
				"@@@prompt:name=guardrails|label=production@@@\n@@@prompt:name=tone|version=3@@@\n@@@prompt:name=guardrails|label=production@@@\n@@@prompt:name=not-a-ref@@@",
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(dependencyRows(p, "agent")).toEqual([
			["guardrails", null, "production", 1],
			["tone", 3, null, 1],
		]);
	});

	it("test_create_without_references_writes_no_rows", async () => {
		const p = promptsProject();
		const response = await create(p, { name: "plain", prompt: "No tags, only {{variables}}." });
		expect(response.status).toBe(201);
		expect(dependencyRows(p, "plain")).toEqual([]);
	});

	it("test_publish_records_references_for_the_new_version_only", async () => {
		const p = promptsProject();
		makePrompt(p, "guardrails");
		makePrompt(p, "tone", { label: "prod" });
		await create(p, { name: "agent", prompt: "@@@prompt:name=guardrails|version=1@@@" });
		const response = await publish(p, "agent", {
			prompt: "@@@prompt:name=tone|label=prod@@@",
			base_version: 1,
		});
		expect(response.status).toBe(200);
		expect(dependencyRows(p, "agent")).toEqual([
			["guardrails", 1, null, 1],
			["tone", null, "prod", 2],
		]);
	});

	it("test_duplicate_records_references_for_the_copy", async () => {
		const p = promptsProject();
		makePrompt(p, "guardrails", { label: "production" });
		await create(p, { name: "original", prompt: "@@@prompt:name=guardrails|label=production@@@" });
		const response = await p.call("POST", "/v0/prompts/original/duplicate", { new_name: "copy" });
		expect(response.status).toBe(201);
		expect(dependencyRows(p, "copy")).toEqual([["guardrails", null, "production", 1]]);
	});

	it("test_create_rejects_more_than_the_reference_limit", async () => {
		const p = promptsProject();
		for (let i = 0; i <= MAX_PROMPT_REFERENCES; i++) makePrompt(p, `partial-${i}`);
		const tags = (count: number) =>
			Array.from({ length: count }, (_, i) => `@@@prompt:name=partial-${i}|version=1@@@`).join(
				"\n",
			);
		const over = await create(p, { name: "over-limit", prompt: tags(MAX_PROMPT_REFERENCES + 1) });
		expect(over.status).toBe(400);
		expect(over.body.code).toBe("too_many_references");
		expect(liveCount(p, "over-limit")).toBe(0);
		expect(dependencyRows(p, "over-limit")).toEqual([]);
		const at = await create(p, { name: "at-limit", prompt: tags(MAX_PROMPT_REFERENCES) });
		expect(at.status).toBe(201);
		expect(dependencyRows(p, "at-limit").length).toBe(MAX_PROMPT_REFERENCES);
	});

	describe("test_create_rejects_unresolvable_references", () => {
		for (const [name, prompt, code] of [
			["missing_prompt", "@@@prompt:name=missing|version=1@@@", "reference_not_found"],
			["missing_version", "@@@prompt:name=guardrails|version=2@@@", "reference_version_not_found"],
			[
				"missing_label",
				"@@@prompt:name=guardrails|label=production@@@",
				"reference_label_not_found",
			],
			["self_reference", "@@@prompt:name=agent|version=1@@@", "self_reference"],
		] as const)
			it(`test_create_rejects_unresolvable_references_${name}`, async () => {
				const p = promptsProject();
				makePrompt(p, "guardrails");
				const response = await create(p, { name: "agent", prompt });
				expect(response.status).toBe(400);
				expect(response.body.code).toBe(code);
				expect(liveCount(p, "agent")).toBe(0);
			});
	});

	it("test_create_rejects_reference_to_prompt_with_references", async () => {
		const p = promptsProject();
		makePrompt(p, "base");
		makePrompt(p, "mid", { prompt: "@@@prompt:name=base|version=1@@@" });
		const response = await create(p, { name: "top", prompt: "@@@prompt:name=mid|version=1@@@" });
		expect(response.status).toBe(400);
		expect(response.body.code).toBe("nested_reference");
	});

	it("test_publish_rejects_references_when_prompt_is_referenced", async () => {
		const p = promptsProject();
		makePrompt(p, "base");
		makePrompt(p, "other");
		await create(p, { name: "parent", prompt: "@@@prompt:name=base|version=1@@@" });
		const response = await publish(p, "base", {
			prompt: "@@@prompt:name=other|version=1@@@",
			base_version: 1,
		});
		expect(response.status).toBe(400);
		expect(response.body.code).toBe("referenced_prompt_cannot_reference");
		expect(response.body.detail).toContain("parent");
	});

	it("test_create_rejects_reference_to_non_text_prompt", async () => {
		const p = promptsProject();
		makePrompt(p, "structured", { prompt: { messages: [{ role: "system", content: "hi" }] } });
		const response = await create(p, {
			name: "agent",
			prompt: "@@@prompt:name=structured|version=1@@@",
		});
		expect(response.status).toBe(400);
		expect(response.body.code).toBe("reference_not_text");
	});

	it("test_archive_conflicts_while_referenced_then_succeeds", async () => {
		const p = promptsProject();
		makePrompt(p, "base");
		await create(p, { name: "parent", prompt: "@@@prompt:name=base|version=1@@@" });
		const response = await p.call("POST", "/v0/prompts/base/archive");
		expect(response.status).toBe(409);
		expect((response.body.extra as Json).referencing_prompts).toEqual(["parent"]);
		expect((await p.call("POST", "/v0/prompts/parent/archive")).status).toBe(204);
		expect((await p.call("POST", "/v0/prompts/base/archive")).status).toBe(204);
	});

	it("test_archive_allowed_when_reference_only_on_inactive_version", async () => {
		const p = promptsProject();
		makePrompt(p, "base");
		await create(p, { name: "parent", prompt: "@@@prompt:name=base|version=1@@@" });
		await publish(p, "parent", { prompt: "no more references", base_version: 1 });
		const response = await p.call("POST", "/v0/prompts/base/archive");
		expect(response.status).toBe(204);
	});

	it("test_create_rejects_oversized_assembly", async () => {
		const p = promptsProject();
		makePrompt(p, "big", { prompt: "x".repeat(600_000) });
		const response = await create(p, {
			name: "agent",
			prompt: `${"y".repeat(500_000)}@@@prompt:name=big|version=1@@@`,
		});
		expect(response.status).toBe(400);
		expect(response.body.code).toBe("assembled_too_large");
	});

	it("test_create_rejects_oversized_assembly_from_repeated_tag", async () => {
		const p = promptsProject();
		makePrompt(p, "big", { prompt: "x".repeat(600_000) });
		const response = await create(p, {
			name: "agent",
			prompt: "@@@prompt:name=big|version=1@@@\n@@@prompt:name=big|version=1@@@",
		});
		expect(response.status).toBe(400);
		expect(response.body.code).toBe("assembled_too_large");
	});

	it("test_archive_ignores_legacy_self_reference_rows", async () => {
		const p = promptsProject();
		const row = makePrompt(p, "solo");
		seedReference(p, row.seq, "solo", "solo", { version: 1 });
		const response = await p.call("POST", "/v0/prompts/solo/archive");
		expect(response.status).toBe(204);
	});

	it("test_referenced_label_cannot_move_to_invalid_target_or_be_deleted", async () => {
		const p = promptsProject();
		makePrompt(p, "other");
		makePrompt(p, "base");
		await publish(p, "base", { prompt: "@@@prompt:name=other|version=1@@@", base_version: 1 });
		await publish(p, "base", { prompt: { messages: [] }, base_version: 2 });
		expect((await p.call("PUT", "/v0/prompts/base/labels/prod", { version: 1 })).status).toBe(201);
		// An unreferenced label can point at a version with references.
		expect((await p.call("PUT", "/v0/prompts/base/labels/staging", { version: 2 })).status).toBe(
			201,
		);
		await create(p, { name: "parent", prompt: "@@@prompt:name=base|label=prod@@@" });
		const toReferences = await p.call("PUT", "/v0/prompts/base/labels/prod", { version: 2 });
		expect(toReferences.status).toBe(400);
		expect(toReferences.body.code).toBe("label_target_has_references");
		const toNonText = await p.call("PUT", "/v0/prompts/base/labels/prod", { version: 3 });
		expect(toNonText.status).toBe(400);
		expect(toNonText.body.code).toBe("label_target_not_text");
		const deleted = await p.call("DELETE", "/v0/prompts/base/labels/prod");
		expect(deleted.status).toBe(409);
		expect((deleted.body.extra as Json).referencing_prompts).toEqual(["parent"]);
		expect((await p.call("POST", "/v0/prompts/parent/archive")).status).toBe(204);
		expect((await p.call("DELETE", "/v0/prompts/base/labels/prod")).status).toBe(204);
	});

	it("test_fetch_resolves_references_into_assembled_content", async () => {
		const p = promptsProject();
		makePrompt(p, "guardrails", { prompt: "Never lie.", label: "production" });
		makePrompt(p, "tone", { prompt: "Be kind.", version: 3 });
		await create(p, {
			name: "agent",
			prompt:
				"Intro\n@@@prompt:name=guardrails|label=production@@@\n@@@prompt:name=tone|version=3@@@",
		});
		const response = await fetchAt(p, "agent");
		expect(response.status).toBe(200);
		expect(response.body.prompt).toBe("Intro\nNever lie.\nBe kind.");
		expect(response.body.resolved_references).toEqual([
			{ name: "guardrails", version: 1, label: "production" },
			{ name: "tone", version: 3, label: null },
		]);
	});

	it("test_fetch_with_resolve_false_returns_raw_tags", async () => {
		const p = promptsProject();
		makePrompt(p, "guardrails", { label: "production" });
		await create(p, { name: "agent", prompt: "@@@prompt:name=guardrails|label=production@@@" });
		const response = await fetchAt(p, "agent", "?resolve=false");
		expect(response.status).toBe(200);
		expect(response.body.prompt).toBe("@@@prompt:name=guardrails|label=production@@@");
	});

	it("test_label_move_changes_the_assembled_fetch", async () => {
		const p = promptsProject();
		makePrompt(p, "guardrails", { prompt: "Old rules.", label: "prod" });
		await create(p, { name: "agent", prompt: "@@@prompt:name=guardrails|label=prod@@@" });
		expect((await sdk(p, "/name/agent/")).body.prompt).toBe("Old rules.");
		await publish(p, "guardrails", { prompt: "New rules.", base_version: 1 });
		await p.call("PUT", "/v0/prompts/guardrails/labels/prod", { version: 2 });
		const second = await sdk(p, "/name/agent/");
		expect(second.body.prompt).toBe("New rules.");
		expect(second.body.resolved_references).toEqual([
			{ name: "guardrails", version: 2, label: "prod" },
		]);
	});

	it("test_fetch_404s_naming_a_missing_referenced_prompt", async () => {
		const p = promptsProject();
		makePrompt(p, "guardrails");
		await create(p, { name: "agent", prompt: "@@@prompt:name=guardrails|version=1@@@" });
		p.sql.db.prepare("UPDATE prompts SET deleted = 1 WHERE name = 'guardrails'").run();
		const response = await fetchAt(p, "agent");
		expect(response.status).toBe(404);
		expect((response.body.extra as Json).reference_name).toBe("guardrails");
		expect(response.body.detail).toContain("guardrails");
		// At the SDKs' path, PostHog's own fields.
		const fetched = await sdk(p, "/name/agent/");
		expect(fetched.status).toBe(404);
		expect(fetched.body.reference_name).toBe("guardrails");
	});

	it("test_fetch_409s_on_nested_references", async () => {
		const p = promptsProject();
		makePrompt(p, "base");
		makePrompt(p, "mid", { prompt: "@@@prompt:name=base|version=1@@@" });
		// Past publish validation, as a raced write would be.
		makePrompt(p, "top", { prompt: "@@@prompt:name=mid|version=1@@@" });
		const response = await fetchAt(p, "top");
		expect(response.status).toBe(409);
		expect((response.body.extra as Json).reference_name).toBe("mid");
	});

	it("test_fetch_409s_when_assembly_exceeds_the_size_cap", async () => {
		const p = promptsProject();
		makePrompt(p, "big", { prompt: "x".repeat(600_000) });
		// Two tags to the same 600k partial: each version is under the cap, the assembly is not.
		makePrompt(p, "agent", {
			prompt: "@@@prompt:name=big|version=1@@@@@@prompt:name=big|version=1@@@",
		});
		const response = await fetchAt(p, "agent");
		expect(response.status).toBe(409);
		expect((response.body.extra as Json).reference_name).toBe("agent");
	});

	it("test_repeated_tags_cost_one_lookup_and_one_provenance_entry", async () => {
		const p = promptsProject();
		makePrompt(p, "guardrails", { prompt: "G.", label: "production" });
		const tag = "@@@prompt:name=guardrails|label=production@@@";
		await create(p, { name: "agent", prompt: `${tag}\n${tag}\n${tag}` });
		const response = await fetchAt(p, "agent");
		expect(response.status).toBe(200);
		expect(response.body.prompt).toBe("G.\nG.\nG.");
		expect(response.body.resolved_references).toEqual([
			{ name: "guardrails", version: 1, label: "production" },
		]);
	});

	it("test_assembly_exactly_at_the_cap_is_accepted", async () => {
		const p = promptsProject();
		makePrompt(p, "big", { prompt: "x".repeat(600_000) });
		const tag = "@@@prompt:name=big|version=1@@@";
		const made = await create(p, {
			name: "agent",
			prompt: `${"y".repeat(1_000_000 - 600_000)}${tag}`,
		});
		expect(made.status).toBe(201);
		const response = await fetchAt(p, "agent");
		expect(response.status).toBe(200);
		expect((response.body.prompt as string).length).toBe(1_000_000);
	});

	it("test_resolve_reports_active_incoming_references", async () => {
		const p = promptsProject();
		makePrompt(p, "base", { label: "production" });
		await create(p, { name: "parent", prompt: "@@@prompt:name=base|label=production@@@" });
		const response = await versionsOf(p, "base");
		expect(response.status).toBe(200);
		expect(response.body.referenced_by).toEqual([
			{ name: "parent", label: "production", version: null },
		]);
		await publish(p, "parent", { prompt: "no more references", base_version: 1 });
		expect((await versionsOf(p, "base")).body.referenced_by).toEqual([]);
	});

	it("test_labeled_list_resolves_references", async () => {
		const p = promptsProject();
		makePrompt(p, "guardrails", { prompt: "G.", label: "shared" });
		const agent = await create(p, {
			name: "agent",
			prompt: "Intro. @@@prompt:name=guardrails|label=shared@@@",
		});
		expect(agent.status).toBe(201);
		await p.call("PUT", "/v0/prompts/agent/labels/production", { version: 1 });
		makePrompt(p, "plain", { prompt: "No tags.", label: "production" });
		// A second row sharing the partial: provenance must survive the memo's hit.
		makePrompt(p, "agent-two", {
			prompt: "Also @@@prompt:name=guardrails|label=shared@@@",
			label: "production",
		});
		const response = await p.call("GET", "/v0/prompts?label=production&content=full");
		expect(response.status).toBe(200);
		const rows = Object.fromEntries(prompts(response).map((row) => [row.name, row])) as Record<
			string,
			Json
		>;
		expect(rows.agent?.prompt).toBe("Intro. G.");
		expect(rows.agent?.resolved_references).toEqual([
			{ name: "guardrails", version: 1, label: "shared" },
		]);
		expect(rows["agent-two"]?.prompt).toBe("Also G.");
		expect(rows["agent-two"]?.resolved_references).toEqual([
			{ name: "guardrails", version: 1, label: "shared" },
		]);
		expect(rows.plain?.prompt).toBe("No tags.");
		expect(rows.plain?.resolved_references).toEqual([]);
	});

	it("test_labeled_list_fails_naming_the_prompt_whose_reference_cannot_resolve", async () => {
		const p = promptsProject();
		makePrompt(p, "healthy", { prompt: "Fine.", label: "production" });
		// A raced write: a labeled prompt referencing a prompt that no longer exists.
		makePrompt(p, "broken", { prompt: "@@@prompt:name=missing|version=1@@@", label: "production" });
		const response = await p.call("GET", "/v0/prompts?label=production&content=full");
		// Never a short page: a paginating client reads one as the end of the results.
		expect(response.status).toBe(404);
		expect((response.body.extra as Json).reference_name).toBe("missing");
		expect(response.body.detail).toContain("broken");
	});

	it("test_labeled_list_passes_tags_through_when_flag_is_off", async () => {
		// Resolution is always on here; `resolve=false` is the half of this test that still applies.
		const p = promptsProject();
		makePrompt(p, "guardrails", { prompt: "G.", label: "shared" });
		makePrompt(p, "agent", {
			prompt: "@@@prompt:name=guardrails|label=shared@@@",
			label: "production",
		});
		const raw = await p.call("GET", "/v0/prompts?label=production&content=full&resolve=false");
		expect((prompts(raw)[0] as Json).prompt).toBe("@@@prompt:name=guardrails|label=shared@@@");
		expect((prompts(raw)[0] as Json).resolved_references).toBeNull();
	});

	it("test_label_cannot_activate_a_version_whose_references_went_dead", async () => {
		const p = promptsProject();
		makePrompt(p, "dep");
		await create(p, { name: "base", prompt: "@@@prompt:name=dep|version=1@@@" });
		// v2 drops the reference, so archiving dep is allowed: only the inactive v1 points at it.
		await publish(p, "base", { prompt: "standalone", base_version: 1 });
		expect((await p.call("POST", "/v0/prompts/dep/archive")).status).toBe(204);
		const response = await p.call("PUT", "/v0/prompts/base/labels/production", { version: 1 });
		expect(response.status).toBe(400);
		expect(response.body.code).toBe("reference_not_found");
	});

	it("test_create_rejects_references_inside_json_payloads", async () => {
		const p = promptsProject();
		makePrompt(p, "guardrails", { label: "production" });
		const response = await create(p, {
			name: "structured",
			prompt: {
				messages: [{ role: "system", content: "@@@prompt:name=guardrails|label=production@@@" }],
			},
		});
		expect(response.status).toBe(400);
		expect(response.body.code).toBe("reference_in_non_text_prompt");
		const tagFree = await create(p, {
			name: "structured",
			prompt: { messages: [{ role: "system", content: "hi" }] },
		});
		expect(tagFree.status).toBe(201);
	});

	it("test_label_parent_listing_is_capped", () => {
		const p = promptsProject();
		makePrompt(p, "base", { label: "production" });
		for (let i = 0; i <= MAX_ACTIVE_REFERENCE_RESULTS; i++) {
			const parent = seed(p, { name: `parent-${i}`, prompt: "x" });
			seedReference(p, parent.seq, `parent-${i}`, "base", { label: "production" });
		}
		const names = p.work.prompts.referencingLabel("base", "production");
		expect(names.length).toBe(MAX_ACTIVE_REFERENCE_RESULTS);
		expect(names).toEqual([...names].sort());
	});
});

describe("TestLLMPromptCache, through the location's cache of the SDKs' path", () => {
	it("test_get_prompt_by_name_from_cache_returns_latest_prompt_with_version_history_metadata", async () => {
		const p = promptsProject();
		const first = seed(p, { name: "cached-prompt", version: 1, is_latest: false, prompt: "v1" });
		const latest = seed(p, { name: "cached-prompt", version: 2, is_latest: true, prompt: "v2" });
		const cached = await sdk(p, "/name/cached-prompt/");
		expect(cached.body.id).toBe(latest.id);
		expect(cached.body.version).toBe(2);
		expect(cached.body.latest_version).toBe(2);
		expect(cached.body.version_count).toBe(2);
		expect(cached.body.first_version_created_at).toBe(iso(first.created_at));
		expect(cached.body.is_latest).toBe(true);
	});

	it("test_get_prompt_by_name_from_cache_returns_historical_prompt_with_latest_metadata", async () => {
		const p = promptsProject();
		const historical = seed(p, {
			name: "cached-prompt",
			version: 1,
			is_latest: false,
			prompt: "v1",
		});
		seed(p, { name: "cached-prompt", version: 2, is_latest: true, prompt: "v2" });
		const cached = await sdk(p, "/name/cached-prompt/", "&version=1");
		expect(cached.body.id).toBe(historical.id);
		expect(cached.body.version).toBe(1);
		expect(cached.body.latest_version).toBe(2);
		expect(cached.body.version_count).toBe(2);
		expect(cached.body.is_latest).toBe(false);
	});

	it("test_first_version_created_at_follows_version_one_not_oldest_timestamp", async () => {
		const p = promptsProject();
		const one = seed(p, { name: "cached-prompt", version: 1, is_latest: false, prompt: "v1" });
		const two = seed(p, { name: "cached-prompt", version: 2, is_latest: true, prompt: "v2" });
		p.sql.db.prepare("UPDATE prompts SET created_at = ? WHERE id = ?").run(p.now(), one.id);
		p.sql.db
			.prepare("UPDATE prompts SET created_at = ? WHERE id = ?")
			.run(p.now() - 86_400_000, two.id);
		const cached = await sdk(p, "/name/cached-prompt/");
		expect(cached.body.first_version_created_at).toBe(iso(p.now()));
	});

	it("test_serialize_prompt_matches_expected_cache_shape", async () => {
		const p = promptsProject();
		seed(p, { name: "serializer-shape" });
		const cached = await sdk(p, "/name/serializer-shape/");
		// PostHog's cache payload, and the outline its view adds.
		expect(new Set(Object.keys(cached.body))).toEqual(
			new Set([
				"id",
				"name",
				"prompt",
				"config",
				"version",
				"created_at",
				"updated_at",
				"deleted",
				"is_latest",
				"latest_version",
				"version_count",
				"first_version_created_at",
				"resolved_references",
				"outline",
			]),
		);
	});

	it("test_get_prompt_by_name_from_cache_hits_latest_loader_once_when_cache_is_warm", async () => {
		const p = promptsProject();
		seed(p, { name: "cached-prompt", version: 1, is_latest: true });
		p.forget();
		await sdk(p, "/name/cached-prompt/");
		await sdk(p, "/name/cached-prompt/");
		expect(p.asks("fetchPrompt")).toBe(1);
	});

	it("test_get_prompt_by_name_from_cache_hits_version_loader_once_when_historical_cache_is_warm", async () => {
		const p = promptsProject();
		seed(p, { name: "cached-prompt", version: 1, is_latest: false, prompt: "v1" });
		seed(p, { name: "cached-prompt", version: 2, is_latest: true, prompt: "v2" });
		await sdk(p, "/name/cached-prompt/");
		p.forget();
		await sdk(p, "/name/cached-prompt/", "&version=1");
		await sdk(p, "/name/cached-prompt/", "&version=1");
		expect(p.asks("fetchPrompt")).toBe(1);
	});

	it("test_invalidate_prompt_latest_cache_forces_latest_loader_on_next_read", async () => {
		const p = promptsProject();
		seed(p, { name: "cached-prompt", version: 1, is_latest: true });
		p.forget();
		await sdk(p, "/name/cached-prompt/");
		await forgetPrompts(p.cache, p.id);
		await sdk(p, "/name/cached-prompt/");
		expect(p.asks("fetchPrompt")).toBe(2);
	});

	it("test_invalidate_prompt_version_cache_forces_version_loader_on_next_read", async () => {
		const p = promptsProject();
		seed(p, { name: "cached-prompt", version: 1, is_latest: false, prompt: "v1" });
		seed(p, { name: "cached-prompt", version: 2, is_latest: true, prompt: "v2" });
		await sdk(p, "/name/cached-prompt/");
		p.forget();
		await sdk(p, "/name/cached-prompt/", "&version=1");
		await forgetPrompts(p.cache, p.id);
		await sdk(p, "/name/cached-prompt/", "&version=1");
		expect(p.asks("fetchPrompt")).toBe(2);
	});

	it("test_name_miss_falls_back_to_db_when_latest_prompt_cache_entry_is_stale", async () => {
		const p = promptsProject();
		seed(p, { name: "existing-prompt", version: 1, is_latest: true });
		await sdk(p, "/name/existing-prompt/");
		// Written past the API: nothing drops what the location keeps.
		seed(p, { name: "new-prompt", version: 1, is_latest: true });
		const cached = await sdk(p, "/name/new-prompt/");
		expect(cached.body.name).toBe("new-prompt");
		expect(cached.body.version).toBe(1);
	});

	it("test_archive_invalidation_clears_sparse_version_cache_for_reused_name", async () => {
		const p = promptsProject();
		const oldV1 = seed(p, {
			name: "reused-prompt",
			version: 1,
			is_latest: false,
			prompt: "old-v1",
		});
		seed(p, { name: "reused-prompt", version: 2, is_latest: true, prompt: "old-v2" });
		const first = await sdk(p, "/name/reused-prompt/", "&version=1");
		expect(first.body.id).toBe(oldV1.id);
		expect((await p.call("POST", "/v0/prompts/reused-prompt/archive")).status).toBe(204);
		const recreated = await create(p, { name: "reused-prompt", prompt: "new-v1" });
		const second = await sdk(p, "/name/reused-prompt/", "&version=1");
		expect(second.body.id).toBe(recreated.body.id);
		expect(second.body.id).not.toBe(oldV1.id);
	});

	it("test_model_signal_invalidates_latest_and_exact_version_caches_on_commit", async () => {
		// PostHog's signal drops a prompt's entries when a row is written; here every write through the API does.
		const p = promptsProject();
		expect((await sdk(p, "/name/signal-prompt/")).status).toBe(404);
		expect((await create(p, { name: "signal-prompt", prompt: "Prompt content" })).status).toBe(201);
		const cached = await sdk(p, "/name/signal-prompt/");
		expect(cached.status).toBe(200);
		expect(cached.body.version).toBe(1);
	});
});

describe("PostHog's SDKs' path, as Plovent serves it", () => {
	it("takes the project's token as `?token=` and a token with `llm_prompt:read` as the bearer", async () => {
		const p = promptsProject();
		seed(p, { name: "support" });
		const reader = await p.issue(["llm_prompt:read"]);
		const counting = await p.issue(["query:read"]);
		const at = (query: string, bearer = reader) =>
			p.call("GET", `${SDK}/name/support/${query}`, undefined, bearer);
		expect((await at(`?token=${TOKEN}`)).status).toBe(200);
		const missing = await at("");
		expect([missing.status, missing.body.attr]).toEqual([400, "token"]);
		const wrong = await at("?token=phc_another_project");
		expect([wrong.status, wrong.body.code]).toEqual([403, "wrong_project"]);
		const scope = await at(`?token=${TOKEN}`, counting);
		expect([scope.status, scope.body.code]).toEqual([403, "missing_scope"]);
		expect((await at(`?token=${TOKEN}`, "prc_not_a_token")).status).toBe(401);
		const patched = await p.call("PATCH", `${SDK}/name/support/?token=${TOKEN}`, {
			prompt: "x",
			base_version: 1,
		});
		expect([patched.status, patched.headers.get("allow")]).toEqual([405, "GET"]);
		// `%40current`, as a client that encodes the path sends it.
		const encoded = await p.call(
			"GET",
			`/posthog/api/environments/%40current/llm_prompts/name/support/?token=${TOKEN}`,
		);
		expect(encoded.status).toBe(200);
	});

	it('answers a miss with PostHog\'s bare `{"detail"}`, in its words', async () => {
		const p = promptsProject();
		seed(p, { name: "support" });
		const missing = await sdk(p, "/name/missing/");
		expect(missing.status).toBe(404);
		expect(missing.body).toEqual({
			detail:
				"No prompt matching 'missing' in this project. List the project's prompts to see which names exist.",
		});
		const version = await sdk(p, "/name/support/", "&version=9");
		expect(version.body).toEqual({
			detail:
				"No prompt matching 'support' at version 9. Fetch it without a version to see which versions it has.",
		});
		const label = await sdk(p, "/name/support/", "&label=production");
		expect(label.body).toEqual({
			detail:
				"No prompt matching 'support' with label 'production'. Fetch it without a label to see which labels it has.",
		});
		// A version's id no live version has is PostHog's first miss, whatever was asked of it.
		const unknown = await sdk(
			p,
			"/name/019f5632-6df1-0000-5093-46d18b1bc987/",
			"&label=production",
		);
		expect(unknown.body).toEqual({
			detail:
				"No prompt matching '019f5632-6df1-0000-5093-46d18b1bc987' in this project. List the project's prompts to see which names exist.",
		});
		const unrouted = await sdk(p, "/resolve/name/support/");
		expect([unrouted.status, unrouted.body]).toEqual([404, { detail: "Not found." }]);
	});

	it("pages its list as DRF pages one, `next` and `previous` on the request's own origin", async () => {
		const p = promptsProject();
		for (let i = 0; i < 105; i++)
			seed(p, { name: `p-${String(i).padStart(3, "0")}`, prompt: `text ${i}` });
		const first = await sdk(p, "/", "&content=full");
		expect(first.status).toBe(200);
		expect(first.body.count).toBe(105);
		expect((first.body.results as Json[]).length).toBe(100);
		expect(first.body.previous).toBeNull();
		expect(first.body.next).toBe(
			`${ORIGIN}${SDK}/?content=full&limit=100&offset=100&token=${TOKEN}`,
		);
		const next = new URL(first.body.next as string);
		const second = await p.call("GET", `${next.pathname}${next.search}`);
		expect((second.body.results as Json[]).length).toBe(5);
		expect(second.body.next).toBeNull();
		expect(second.body.previous).toBe(`${ORIGIN}${SDK}/?content=full&limit=100&token=${TOKEN}`);
		// What both SDKs read of a row: text, a name, a whole version, every label, and no `label`.
		for (const row of first.body.results as Json[]) {
			expect(typeof row.prompt).toBe("string");
			expect(Number.isInteger(row.version)).toBe(true);
			expect(Array.isArray(row.all_labels)).toBe(true);
			expect("label" in row).toBe(false);
		}
	});

	it("ends a page before the prompt that would take its content past 8 MB, `next` from there", async () => {
		const p = promptsProject();
		for (let i = 0; i < 10; i++) seed(p, { name: `big-${i}`, prompt: `${i}`.repeat(990_000) });
		const first = await sdk(p, "/", "&content=full");
		const held = (first.body.results as Json[]).length;
		expect(held).toBe(8);
		expect(first.body.count).toBe(10);
		expect(new URL(first.body.next as string).searchParams.get("offset")).toBe("8");
		const listed = await p.call("GET", "/v0/prompts?content=full");
		expect([prompts(listed).length, listed.body.has_more, listed.body.next_offset]).toEqual([
			8,
			true,
			8,
		]);
	});

	it("keeps an answer a minute in the location, dropped there at once by a change through the API", async () => {
		const p = promptsProject();
		seed(p, { name: "support", prompt: "v1" });
		expect((await sdk(p, "/name/support/")).body.prompt).toBe("v1");
		// Changed past the API, as another location's change is seen here: within the minute.
		p.sql.db
			.prepare("UPDATE prompts SET prompt = ? WHERE name = 'support'")
			.run(JSON.stringify("v1, changed"));
		p.later(59_000);
		expect((await sdk(p, "/name/support/")).body.prompt).toBe("v1");
		p.later(2000);
		expect((await sdk(p, "/name/support/")).body.prompt).toBe("v1, changed");
		// Through the API here: at once.
		await publish(p, "support", { prompt: "v2", base_version: 1 });
		expect((await sdk(p, "/name/support/")).body.prompt).toBe("v2");
	});

	it("asks the object every time where the deployment keeps no cache", async () => {
		const p = promptsProject({ cache: false });
		seed(p, { name: "support" });
		p.forget();
		await sdk(p, "/name/support/");
		await sdk(p, "/name/support/");
		expect(p.asks("fetchPrompt")).toBe(2);
	});

	it("lists each prompt's history as a fetch answers it: version 1's time, which it orders by", async () => {
		const p = promptsProject();
		const one = seed(p, { name: "later-first", version: 1, is_latest: false, prompt: "v1" });
		const two = seed(p, { name: "later-first", version: 2, is_latest: true, prompt: "v2" });
		seed(p, { name: "between", version: 1, is_latest: true });
		p.sql.db.prepare("UPDATE prompts SET created_at = ? WHERE id = ?").run(p.now() + 5000, one.id);
		p.sql.db.prepare("UPDATE prompts SET created_at = ? WHERE id = ?").run(p.now() - 5000, two.id);
		const listed = await p.call("GET", "/v0/prompts?order_by=first_version_created_at");
		expect(prompts(listed).map((row) => [row.name, row.first_version_created_at])).toEqual([
			["between", iso(p.now())],
			["later-first", iso(p.now() + 5000)],
		]);
	});

	it("archives no prompt where there is none: PostHog's 404, in its words", async () => {
		const p = promptsProject();
		const response = await p.call("POST", "/v0/prompts/missing/archive");
		expect(response.status).toBe(404);
		expect(response.body.detail).toBe(
			"No prompt matching 'missing' in this project. List the project's prompts to see which names exist.",
		);
	});

	it("says in `GET /v0` that prompts are kept", async () => {
		const p = promptsProject();
		const discovered = await p.call("GET", "/v0");
		expect((discovered.body.features as Json).prompts).toBe(true);
	});
});
