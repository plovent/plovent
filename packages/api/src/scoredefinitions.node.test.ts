/**
 * Scorers (API.md §5.43), held to PostHog's tests of them at `019dfc5109`
 * (`products/ai_observability/backend/api/test/test_score_definitions.py`):
 * `TestScoreDefinitionsApi` and `TestScoreDefinitionVersionQueries`, 38 of
 * their 43 cases. Each test is named after PostHog's, a parameterized one's
 * rows after their names. A project starts empty, asked through the API
 * with the admin token; where a PostHog test writes the model
 * (`definition.save()`, `definition.create_new_version()`), this writes the
 * flags object's documents as the model would save them (`saved`,
 * `createNewVersion`). PostHog's patches of the view and the model between
 * a request's read and its write are the flags object, acting once after
 * the request first reads the scorer (`afterRead`), or failing its write
 * (`failWrite`).
 *
 * Asserted as PostHog asserts, but where plovent differs by design:
 * - A scorer's `created_by` is the token's id (`admin`), not a user.
 * - A scorer's versions are `{versions, count, next_cursor}`, where
 *   PostHog's page is `{results, count, next_cursor}`; the cursor is this
 *   API's, so the forged ones of `TestScoreDefinitionVersionQueries` are
 *   forged as this API makes cursors.
 * - The stale version's number is the 409's `extra.current_version`.
 * - Unknown fields are refused (API.md §3.3): a `kind` smuggled into
 *   `new_version` is refused by name (`attr: "kind"`), where PostHog
 *   ignores it; the test then sends the config alone and holds PostHog's
 *   point, that it is read as the scorer's own kind.
 * - A token holding only PostHog's `offline_evaluation_ingestion:write`
 *   has no counterpart (offline experiments are not built): a token for
 *   evaluations, `evaluation:read`, stands in for one without the scorers'
 *   scope.
 * - A failed write of the scorer leaves no version behind where it is known
 *   not to have landed, as PostHog's transaction rolls one back; the
 *   versions read are the scorer's chain either way.
 *
 * Left out:
 * - Telemetry: `test_create_reports_user_action`,
 *   `test_patch_reports_user_action` and both rows of
 *   `test_new_version_reports_user_action` (`report_user_action`); plovent
 *   reports nothing of its users.
 * - Per-object access control: `test_version_reads_hide_denied_scorers`;
 *   plovent's tokens hold scopes, not grants on one scorer.
 *
 * Then plovent's own: the answers' shapes, the refusals of what a change
 * may not change, the list's pages and filters' refusals, PostHog's lock
 * where no `base_version` is sent, and the chain's indifference to a
 * version that never landed.
 */

import { MemoryFlagStore } from "@plovent/flags";
import type { EvaluationDoc, EvaluationDocKind, EvaluationDocWrite } from "@plovent/flags";
import { uuidT } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { encodeKeyset } from "./keyset.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = {
	ADMIN_TOKEN: ADMIN,
	PROJECT_ID: "test",
	PUBLIC_URL: "https://plovent.example",
};

type Json = Record<string, unknown>;

interface Answer {
	status: number;
	body: Json & { detail?: string; attr?: string };
	headers: Headers;
}

/** A scorer as the flags object keeps it, as a test reads one. */
interface Definition {
	id: string;
	name: string;
	description: string;
	kind: string;
	archived: boolean;
	current_version: number;
	current_version_id: string;
	config: Json;
	created_by: string | null;
	created_at: number;
	updated_at: number;
}

interface Version {
	id: string;
	definition_id: string;
	version: number;
	config: Json;
	previous_version_id: string | null;
	created_by: string | null;
	created_at: number;
	updated_at: number;
}

/**
 * The flags object, where a test may act between a request's reads and its
 * writes, as PostHog's tests patch the view and the model.
 */
class TestFlagStore extends MemoryFlagStore {
	/** Runs once, after the next read of a scorer: another writer's change landing meanwhile. */
	afterRead: (() => Promise<void>) | null = null;
	/** The next write of a scorer fails: before it is kept, or after. */
	failWrite: "before" | "after" | null = null;

	override async evaluationDoc(kind: EvaluationDocKind, id: string) {
		const doc = await super.evaluationDoc(kind, id);
		const act = kind === "score_definition" ? this.afterRead : null;
		if (act) {
			this.afterRead = null;
			await act();
		}
		return doc;
	}

	override async putEvaluationDoc(
		kind: EvaluationDocKind,
		doc: EvaluationDoc,
		write?: EvaluationDocWrite,
	) {
		const failing = kind === "score_definition" ? this.failWrite : null;
		if (failing === null) return super.putEvaluationDoc(kind, doc, write);
		this.failWrite = null;
		if (failing === "after") await super.putEvaluationDoc(kind, doc, write);
		throw new Error("Metadata persistence failed");
	}
}

/** An empty project, asked through the API at a clock a test may move. */
function project() {
	const flags = new TestFlagStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: Date.parse("2026-10-01T00:00:00Z") };
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		token = ADMIN,
	): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{ tokens, flags, now: () => clock.now },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return {
			status: response.status,
			body: text ? (JSON.parse(text) as Json) : {},
			headers: response.headers,
		};
	};
	/** A token holding only these scopes. */
	const issue = async (scopes: string[]): Promise<string> => {
		const made = await call("POST", "/v0/tokens", { label: "test", scopes });
		if (made.status !== 201) throw new Error(`no token: ${JSON.stringify(made.body)}`);
		return made.body.token as string;
	};
	return { call, issue, flags, clock };
}

type Project = ReturnType<typeof project>;

const ENDPOINT = "/v0/score_definitions";

/** A scorer as kept: PostHog's `refresh_from_db()`. */
async function kept(p: Project, id: string): Promise<Definition> {
	const doc = await p.flags.evaluationDoc("score_definition", id);
	if (!doc) throw new Error(`no scorer ${id}`);
	return doc as unknown as Definition;
}

/** Every version document kept for a scorer, by number: PostHog's `definition.versions`. */
async function versionsKept(p: Project, id: string): Promise<Version[]> {
	return ((await p.flags.evaluationDocs("score_definition_version")) as unknown as Version[])
		.filter((version) => version.definition_id === id)
		.sort((a, b) => a.version - b.version);
}

/** A scorer's current version, as kept: PostHog's `definition.current_version`. */
async function currentVersion(p: Project, id: string): Promise<Version> {
	const definition = await kept(p, id);
	const doc = await p.flags.evaluationDoc(
		"score_definition_version",
		definition.current_version_id,
	);
	if (!doc) throw new Error(`no version ${definition.current_version_id}`);
	return doc as unknown as Version;
}

/** A scorer changed as `definition.save()` saves one, straight to the flags object. */
async function saved(p: Project, id: string, change: Partial<Definition>): Promise<void> {
	const definition = await kept(p, id);
	const written = await p.flags.putEvaluationDoc("score_definition", {
		...definition,
		...change,
		updated_at: Math.max(p.clock.now, definition.updated_at + 1),
	} as unknown as EvaluationDoc);
	if (!("doc" in written)) throw new Error(JSON.stringify(written.refused));
}

/** PostHog's `definition.create_new_version(config=…)`, straight to the flags object. */
async function createNewVersion(p: Project, id: string, config: Json): Promise<Version> {
	const definition = await kept(p, id);
	const version: Version = {
		id: uuidT(p.clock.now),
		definition_id: id,
		version: definition.current_version + 1,
		config,
		previous_version_id: definition.current_version_id,
		created_by: "admin",
		created_at: p.clock.now,
		updated_at: p.clock.now,
	};
	await p.flags.putEvaluationDoc("score_definition_version", version as unknown as EvaluationDoc);
	await saved(p, id, {
		current_version: version.version,
		current_version_id: version.id,
		config,
	});
	return version;
}

function defaultConfigForKind(kind: string): Json {
	if (kind === "categorical") {
		return {
			options: [
				{ key: "good", label: "Good" },
				{ key: "bad", label: "Bad" },
			],
		};
	}
	if (kind === "numeric") return { min: 0, max: 1, step: 0.1 };
	if (kind === "boolean") return { true_label: "Yes", false_label: "No" };
	throw new Error(`Unsupported kind: ${kind}`);
}

/** PostHog's `_create_definition`: made through the API, archived after as the model saves it. */
async function createDefinition(
	p: Project,
	{
		name = "Quality",
		kind = "categorical",
		archived = false,
		config,
	}: { name?: string; kind?: string; archived?: boolean; config?: Json } = {},
): Promise<Definition> {
	const response = await p.call("POST", ENDPOINT, {
		name,
		kind,
		config: config ?? defaultConfigForKind(kind),
	});
	expect(response.status, JSON.stringify(response.body)).toBe(201);
	const id = response.body.id as string;
	if (archived) await saved(p, id, { archived: true });
	return kept(p, id);
}

const ids = (answer: Answer) =>
	(answer.body.score_definitions as Json[]).map((definition) => definition.id);

describe("TestScoreDefinitionsApi", () => {
	it.each([
		[
			"categorical_single",
			{
				name: "Quality",
				kind: "categorical",
				config: {
					options: [
						{ key: "good", label: "Good" },
						{ key: "bad", label: "Bad" },
					],
				},
			},
		],
		[
			"categorical_multiple",
			{
				name: "Themes",
				kind: "categorical",
				config: {
					options: [
						{ key: "helpful", label: "Helpful" },
						{ key: "accurate", label: "Accurate" },
						{ key: "complete", label: "Complete" },
					],
					selection_mode: "multiple",
					min_selections: 1,
					max_selections: 2,
					passing_rule: { categories: ["accurate", "helpful"] },
				},
			},
		],
		[
			"numeric",
			{
				name: "Score",
				kind: "numeric",
				config: { min: 0, max: 5, step: 1, passing_rule: { operator: "gte", threshold: 3 } },
			},
		],
		[
			"boolean",
			{
				name: "Resolved",
				kind: "boolean",
				config: { true_label: "Yes", false_label: "No", true_is_failure: false },
			},
		],
	] as const)(
		"test_can_create_score_definitions_for_all_supported_kinds %s",
		async (_name, payload) => {
			const p = project();
			const response = await p.call("POST", ENDPOINT, payload);

			expect(response.status, JSON.stringify(response.body)).toBe(201);
			const definition = await kept(p, response.body.id as string);
			const current = await currentVersion(p, definition.id);
			expect(definition.created_by).toBe("admin");
			expect(definition.kind).toBe(payload.kind);
			expect(current.version).toBe(1);
			expect(current.config).toEqual(payload.config);
		},
	);

	it("test_patch_updates_metadata_without_creating_a_new_version", async () => {
		const p = project();
		const definition = await createDefinition(p);

		const response = await p.call("PATCH", `${ENDPOINT}/${definition.id}`, {
			name: "Updated quality",
			description: "Updated description",
			archived: true,
		});

		expect(response.status, JSON.stringify(response.body)).toBe(200);
		const refreshed = await kept(p, definition.id);
		expect(refreshed.name).toBe("Updated quality");
		expect(refreshed.description).toBe("Updated description");
		expect(refreshed.archived).toBe(true);
		expect((await currentVersion(p, definition.id)).version).toBe(1);
		expect(await versionsKept(p, definition.id)).toHaveLength(1);
	});

	it("test_create_starts_active", async () => {
		const p = project();
		const response = await p.call("POST", ENDPOINT, {
			name: "Customer Satisfaction",
			kind: "boolean",
			config: { true_label: "Good", false_label: "Bad" },
		});

		expect(response.status).toBe(201);
		expect((await kept(p, response.body.id as string)).archived).toBe(false);
	});

	it.each([
		["numeric_with_categorical_keys", "numeric", { options: [{ key: "a", label: "A" }] }],
		["boolean_with_numeric_keys", "boolean", { min: 0, max: 1 }],
		["categorical_with_boolean_keys", "categorical", { true_label: "Yes", false_label: "No" }],
	] as const)(
		"test_create_rejects_config_keys_that_do_not_match_kind %s",
		async (_name, kind, config) => {
			const p = project();
			const response = await p.call("POST", ENDPOINT, { name: "Mismatch", kind, config });

			expect(response.status).toBe(400);
			expect(response.body.attr).toBe("config");
			expect(response.body.detail).toContain("Unsupported keys");
		},
	);

	it("test_response_exposes_current_version_id", async () => {
		const p = project();
		const response = await p.call("POST", ENDPOINT, {
			name: "Quality",
			kind: "categorical",
			config: {
				options: [
					{ key: "good", label: "Good" },
					{ key: "bad", label: "Bad" },
				],
			},
		});

		expect(response.status).toBe(201);
		const definition = await kept(p, response.body.id as string);
		expect(response.body.current_version).toBe(1);
		expect(response.body.current_version_id).toBe(definition.current_version_id);
	});

	it("test_create_rejects_archived_scorers", async () => {
		const p = project();
		const response = await p.call("POST", ENDPOINT, {
			name: "Customer Satisfaction",
			kind: "boolean",
			archived: true,
			config: { true_label: "Good", false_label: "Bad" },
		});

		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("archived");
		expect(response.body.detail).toBe("New scorers must be created as active.");
	});

	it("test_new_version_creates_immutable_snapshot_and_advances_current_version", async () => {
		const p = project();
		const definition = await createDefinition(p);
		const originalConfig = (await currentVersion(p, definition.id)).config;
		const config = {
			options: [
				{ key: "pass", label: "Pass" },
				{ key: "needs_work", label: "Needs work" },
				{ key: "fail", label: "Fail" },
			],
			selection_mode: "multiple",
			min_selections: 1,
			max_selections: 2,
		};

		const response = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			name: "Updated scorer",
			description: "Updated description",
			base_version: 1,
			config,
		});

		expect(response.status, JSON.stringify(response.body)).toBe(200);
		const refreshed = await kept(p, definition.id);
		expect((await currentVersion(p, definition.id)).version).toBe(2);
		expect([refreshed.name, refreshed.description]).toEqual([
			"Updated scorer",
			"Updated description",
		]);
		const versions = await versionsKept(p, definition.id);
		expect(versions).toHaveLength(2);
		expect(versions[0]?.config).toEqual(originalConfig);
		expect(versions[1]?.config).toEqual(config);
	});

	it("test_version_history_preserves_identical_bumps_and_archived_versions_across_pages", async () => {
		const p = project();
		const definition = await createDefinition(p, { kind: "numeric" });
		const original = await currentVersion(p, definition.id);
		const bumped = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			config: original.config,
		});
		expect(bumped.status, JSON.stringify(bumped.body)).toBe(200);
		expect(bumped.body.current_version_id).not.toBe(original.id);
		await saved(p, definition.id, { archived: true });
		const endpoint = `${ENDPOINT}/${definition.id}/versions`;

		const first = await p.call("GET", `${endpoint}?limit=1`);
		expect(first.status, JSON.stringify(first.body)).toBe(200);
		expect(first.body.count).toBe(2);
		expect((first.body.versions as Json[]).map((row) => row.version)).toEqual([2]);
		await createNewVersion(p, definition.id, { min: -1, max: 1 });
		const second = await p.call(
			"GET",
			`${endpoint}?limit=1&cursor=${encodeURIComponent(first.body.next_cursor as string)}`,
		);
		expect(second.status, JSON.stringify(second.body)).toBe(200);
		expect(second.body.count).toBe(3);
		expect((second.body.versions as Json[]).map((row) => row.id)).toEqual([original.id]);
		expect(second.body.next_cursor).toBeNull();

		const historical = await p.call("GET", `${endpoint}/${original.id}`);
		expect(historical.status, JSON.stringify(historical.body)).toBe(200);
		expect(historical.body.config).toEqual(original.config);
		expect(historical.body.definition_id).toBe(definition.id);
		expect(historical.body.kind).toBe("numeric");
		const other = await createDefinition(p, { name: "Another scorer" });
		expect((await p.call("GET", `${endpoint}/${other.current_version_id}`)).status).toBe(404);
		const invalidLimit = await p.call("GET", `${endpoint}?limit=101`);
		expect(invalidLimit.status).toBe(400);
		expect(invalidLimit.body.attr).toBe("limit");
		const unexpectedQuery = await p.call("GET", `${endpoint}/${original.id}?limit=1`);
		expect(unexpectedQuery.status).toBe(400);
		expect(unexpectedQuery.body.attr).toBe("limit");
	});

	it.each([
		["read", ["llm_analytics:read"], 200],
		// PostHog's `offline_evaluation_ingestion:write`, which plovent has not: a token for something else.
		["upload_only", ["evaluation:read"], 403],
	] as const)(
		"test_version_reads_require_scorer_read_scope %s",
		async (_name, scopes, expectedStatus) => {
			const p = project();
			const definition = await createDefinition(p);
			const token = await p.issue([...scopes]);
			for (const suffix of ["", `/${definition.current_version_id}`]) {
				const response = await p.call(
					"GET",
					`${ENDPOINT}/${definition.id}/versions${suffix}`,
					undefined,
					token,
				);
				expect(response.status, `${suffix}: ${JSON.stringify(response.body)}`).toBe(expectedStatus);
			}
		},
	);

	it("test_new_version_with_matching_base_version_advances_to_v2", async () => {
		const p = project();
		const definition = await createDefinition(p);

		const response = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			base_version: 1,
			config: {
				options: [
					{ key: "pass", label: "Pass" },
					{ key: "fail", label: "Fail" },
				],
			},
		});

		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect((await currentVersion(p, definition.id)).version).toBe(2);
	});

	it("test_create_new_version_raises_when_base_version_is_stale_at_lock_time", async () => {
		// PostHog's model-level guarantee: the base_version check happens where the write lands, not
		// where the request first read the scorer. Here another writer advances the scorer to v2 right
		// after this request read v1, so the check a read made would pass, and only the write's can fail.
		const p = project();
		const definition = await createDefinition(p);
		p.flags.afterRead = async () => {
			await createNewVersion(p, definition.id, { options: [{ key: "winner", label: "Winner" }] });
		};

		const response = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			config: { options: [{ key: "loser", label: "Loser" }] },
			base_version: 1,
		});

		expect(response.status, JSON.stringify(response.body)).toBe(409);
		expect(response.body.extra).toEqual({ current_version: 2 });
		// No third version was created, and none was left behind.
		expect(await versionsKept(p, definition.id)).toHaveLength(2);
		expect((await currentVersion(p, definition.id)).config).toEqual({
			options: [{ key: "winner", label: "Winner" }],
		});
	});

	it("test_new_version_with_stale_base_version_returns_409", async () => {
		const p = project();
		const definition = await createDefinition(p);
		// Someone else bumps the scorer to v2 first.
		await createNewVersion(p, definition.id, {
			options: [{ key: "intermediate", label: "Intermediate" }],
		});

		const response = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			base_version: 1,
			name: "Stale name",
			description: "Stale description",
			config: { options: [{ key: "stale", label: "Stale" }] },
		});

		expect(response.status).toBe(409);
		expect(response.body).toMatchObject({
			type: "invalid_request",
			code: "conflict",
			detail: "The scorer changed since you opened it. Reload the latest version and try again.",
			extra: { current_version: 2 },
		});
		const refreshed = await kept(p, definition.id);
		// Scorer still at v2: the stale request did not bump it.
		expect((await currentVersion(p, definition.id)).version).toBe(2);
		expect([refreshed.name, refreshed.description]).toEqual([
			definition.name,
			definition.description,
		]);
	});

	it("test_new_version_rolls_back_when_metadata_persistence_fails", async () => {
		const p = project();
		const definition = await createDefinition(p);
		const originalCount = (await versionsKept(p, definition.id)).length;
		p.flags.failWrite = "before";

		const response = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			name: "Updated name",
			description: "Updated description",
			config: (await currentVersion(p, definition.id)).config,
		});

		expect(response.status).toBe(500);
		const refreshed = await kept(p, definition.id);
		expect(refreshed.current_version_id).toBe(definition.current_version_id);
		expect([refreshed.name, refreshed.description]).toEqual([
			definition.name,
			definition.description,
		]);
		expect(await versionsKept(p, definition.id)).toHaveLength(originalCount);
	});

	it("test_new_version_applies_metadata_written_concurrently_before_the_lock", async () => {
		const p = project();
		const definition = await createDefinition(p);
		p.flags.afterRead = async () => {
			await saved(p, definition.id, { name: "Renamed elsewhere" });
		};

		const response = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			base_version: 1,
			name: definition.name,
			config: (await currentVersion(p, definition.id)).config,
		});

		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect((await kept(p, definition.id)).name).toBe(definition.name);
		expect(response.body.name).toBe(definition.name);
	});

	it.each([
		["smuggle_boolean_kind_with_boolean_config", "categorical", "boolean", { true_label: "Yes" }],
		["smuggle_numeric_kind_with_numeric_config", "categorical", "numeric", { min: 0, max: 1 }],
		[
			"smuggle_categorical_kind_with_categorical_config",
			"boolean",
			"categorical",
			{ options: [{ key: "a", label: "A" }] },
		],
	] as const)(
		"test_new_version_ignores_kind_smuggled_in_body %s",
		async (_name, scorerKind, smuggledKind, config) => {
			const p = project();
			const definition = await createDefinition(p, { kind: scorerKind });
			const path = `${ENDPOINT}/${definition.id}/new_version`;

			// Refused by name, as this API refuses every field a write does not take.
			const smuggled = await p.call("POST", path, { kind: smuggledKind, config });
			expect(smuggled.status).toBe(400);
			expect(smuggled.body.attr).toBe("kind");
			// And the config alone is read as the scorer's own kind, never the one sent.
			const response = await p.call("POST", path, { config });
			expect(response.status).toBe(400);
			expect(response.body.attr).toBe("config");
			expect(response.body.detail).toContain("Unsupported keys");
			expect((await currentVersion(p, definition.id)).version).toBe(1);
		},
	);

	it.each([
		["write_scope_allowed", ["llm_analytics:write"], 200],
		["read_scope_denied", ["llm_analytics:read"], 403],
		["wrong_scope_denied", ["insight:write"], 403],
	] as const)("test_new_version_pak_scope %s", async (_name, scopes, expectedStatus) => {
		const p = project();
		const definition = await createDefinition(p);
		const token = await p.issue([...scopes]);

		const response = await p.call(
			"POST",
			`${ENDPOINT}/${definition.id}/new_version`,
			{ config: { options: [{ key: "pak-pass", label: "Pass" }] } },
			token,
		);

		expect(response.status, JSON.stringify(response.body)).toBe(expectedStatus);
	});

	it("test_list_defaults_to_active_only_and_respects_archived_param", async () => {
		const p = project();
		const active = await createDefinition(p, { name: "Active scorer" });
		const archived = await createDefinition(p, { name: "Archived scorer", archived: true });

		// Default: no archived param, active only.
		let response = await p.call("GET", ENDPOINT);
		expect(response.status).toBe(200);
		expect(ids(response)).toContain(active.id);
		expect(ids(response)).not.toContain(archived.id);

		// archived=false: active only, as the default.
		response = await p.call("GET", `${ENDPOINT}?archived=false`);
		expect(ids(response)).toContain(active.id);
		expect(ids(response)).not.toContain(archived.id);

		// archived=true: archived only.
		response = await p.call("GET", `${ENDPOINT}?archived=true`);
		expect(ids(response)).not.toContain(active.id);
		expect(ids(response)).toContain(archived.id);
	});

	it.each([
		["empty", ""],
		["whitespace", "   "],
		["unparseable", "invalid"],
	] as const)(
		"test_list_treats_non_boolean_archived_param_as_default_active_only %s",
		async (_name, value) => {
			const p = project();
			const active = await createDefinition(p, { name: "Active scorer" });
			const archived = await createDefinition(p, { name: "Archived scorer", archived: true });

			const response = await p.call("GET", `${ENDPOINT}?archived=${encodeURIComponent(value)}`);

			expect(response.status, JSON.stringify(response.body)).toBe(200);
			expect(ids(response)).toContain(active.id);
			expect(ids(response)).not.toContain(archived.id);
		},
	);

	it("test_list_supports_search_kind_archived_and_ordering", async () => {
		const p = project();
		const active = await createDefinition(p, { name: "Quality", kind: "categorical" });
		const archived = await createDefinition(p, {
			name: "Resolved",
			kind: "boolean",
			archived: true,
		});

		const response = await p.call(
			"GET",
			`${ENDPOINT}?search=resolved&kind=boolean&archived=true&order_by=name`,
		);

		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(ids(response)).toEqual([archived.id]);
		expect(ids(response)).not.toContain(active.id);
	});
});

describe("TestScoreDefinitionVersionQueries", () => {
	it.each([
		["zero_limit", () => "limit=0", "limit"],
		["oversized_limit", () => "limit=101", "limit"],
		["malformed_cursor", () => "cursor=invalid", "cursor"],
		[
			"oversized_cursor_version",
			(id: string) =>
				`cursor=${encodeKeyset(`score_definition_versions/${id}`, new URLSearchParams(), [2147483648, crypto.randomUUID()])}`,
			"cursor",
		],
		[
			"invalid_cursor_uuid",
			(id: string) =>
				`cursor=${encodeKeyset(`score_definition_versions/${id}`, new URLSearchParams(), [1, "not-a-uuid"])}`,
			"cursor",
		],
		["repeated_limit", () => "limit=1&limit=2", "limit"],
		["unsupported_filter", () => "search=quality", "search"],
	] as const)("test_rejects_unbounded_or_unsupported_queries %s", async (_name, query, field) => {
		const p = project();
		const definition = await createDefinition(p);

		const response = await p.call(
			"GET",
			`${ENDPOINT}/${definition.id}/versions?${query(definition.id)}`,
		);

		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.attr).toBe(field);
	});
});

// ---- plovent's own ------------------------------------------------------------------------

describe("answers", () => {
	it("answers a scorer and a version in PostHog's fields, times in ISO 8601", async () => {
		const p = project();
		const made = await p.call("POST", ENDPOINT, {
			name: "  Quality  ",
			kind: "numeric",
			config: { max: 5, min: 0 },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toEqual({
			id: expect.any(String),
			name: "Quality",
			description: "",
			kind: "numeric",
			archived: false,
			current_version: 1,
			current_version_id: expect.any(String),
			config: { min: 0, max: 5 },
			created_by: "admin",
			created_at: "2026-10-01T00:00:00Z",
			updated_at: "2026-10-01T00:00:00Z",
		});
		expect(Object.keys(made.body)).toEqual([
			"id",
			"name",
			"description",
			"kind",
			"archived",
			"current_version",
			"current_version_id",
			"config",
			"created_by",
			"created_at",
			"updated_at",
		]);
		const read = await p.call("GET", `${ENDPOINT}/${made.body.id as string}`);
		expect(read.body).toEqual(made.body);

		const version = await p.call(
			"GET",
			`${ENDPOINT}/${made.body.id as string}/versions/${made.body.current_version_id as string}`,
		);
		expect(version.body).toEqual({
			id: made.body.current_version_id,
			definition_id: made.body.id,
			version: 1,
			kind: "numeric",
			config: { min: 0, max: 5 },
			created_at: "2026-10-01T00:00:00Z",
			created_by: "admin",
		});
		const versions = await p.call("GET", `${ENDPOINT}/${made.body.id as string}/versions`);
		expect(versions.body).toEqual({ versions: [version.body], count: 1, next_cursor: null });
	});

	it("answers a new version 200 with the scorer, its config and number moved on", async () => {
		const p = project();
		const definition = await createDefinition(p, { kind: "boolean" });
		p.clock.now += 60_000;

		const response = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			config: { true_is_failure: true },
			description: null,
		});

		expect(response.status).toBe(200);
		expect(response.body).toMatchObject({
			current_version: 2,
			config: { true_is_failure: true },
			description: "",
			created_at: "2026-10-01T00:00:00Z",
			updated_at: "2026-10-01T00:01:00Z",
		});
		expect(response.body.current_version_id).toBe(
			(await kept(p, definition.id)).current_version_id,
		);
	});

	it("reads an archived scorer, and refuses one that is not there", async () => {
		const p = project();
		const definition = await createDefinition(p, { archived: true });
		expect((await p.call("GET", `${ENDPOINT}/${definition.id}`)).body.archived).toBe(true);
		const missing = await p.call("GET", `${ENDPOINT}/${crypto.randomUUID()}`);
		expect(missing.status).toBe(404);
		expect(missing.body.code).toBe("not_found");
		expect((await p.call("GET", `${ENDPOINT}/Quality`)).status).toBe(404);
		expect((await p.call("POST", `${ENDPOINT}/Quality/new_version`, {})).status).toBe(404);
	});

	it("deletes no scorer: 405, as PostHog's view takes no DELETE", async () => {
		const p = project();
		const definition = await createDefinition(p);
		const response = await p.call("DELETE", `${ENDPOINT}/${definition.id}`);
		expect(response.status).toBe(405);
		expect(response.headers.get("allow")).toBe("GET, PATCH");
		expect(await kept(p, definition.id)).toBeTruthy();
	});
});

describe("what a change may not change", () => {
	it.each([
		["config", { config: { options: [{ key: "a", label: "A" }] } }],
		["kind", { kind: "boolean" }],
		["base_version", { base_version: 1 }],
		["current_version", { current_version: 3 }],
		["team", { team: 1 }],
	] as const)("refuses %s in a PATCH", async (field, body) => {
		const p = project();
		const definition = await createDefinition(p);
		const response = await p.call("PATCH", `${ENDPOINT}/${definition.id}`, body);
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({ code: "unknown_field", attr: field });
		expect(await kept(p, definition.id)).toEqual(definition);
	});

	it("moves nothing for a change of nothing, not even updated_at", async () => {
		const p = project();
		const definition = await createDefinition(p);
		p.clock.now += 60_000;
		const response = await p.call("PATCH", `${ENDPOINT}/${definition.id}`, {
			name: definition.name,
			archived: false,
		});
		expect(response.status).toBe(200);
		expect(await kept(p, definition.id)).toEqual(definition);
	});

	it("checks a PATCH's body before looking the scorer up, as PostHog's @validated_request does", async () => {
		const p = project();
		const response = await p.call("PATCH", `${ENDPOINT}/${crypto.randomUUID()}`, { name: "" });
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({ detail: "This field may not be blank.", attr: "name" });
	});

	it("applies a rename on a fresh read where another change came first, as PostHog saves only what changed", async () => {
		const p = project();
		const definition = await createDefinition(p);
		p.flags.afterRead = async () => {
			await createNewVersion(p, definition.id, { options: [{ key: "later", label: "Later" }] });
		};
		const response = await p.call("PATCH", `${ENDPOINT}/${definition.id}`, { name: "Renamed" });
		expect(response.status).toBe(200);
		const refreshed = await kept(p, definition.id);
		expect(refreshed.name).toBe("Renamed");
		// The version another writer made meanwhile is not undone.
		expect(refreshed.current_version).toBe(2);
		expect(response.body.current_version).toBe(2);
	});
});

describe("refusals", () => {
	it.each([
		["a name missing", { kind: "boolean", config: {} }, "name", "This field is required."],
		[
			"a name blank",
			{ name: "  ", kind: "boolean", config: {} },
			"name",
			"This field may not be blank.",
		],
		[
			"a name over 255 characters",
			{ name: "n".repeat(256), kind: "boolean", config: {} },
			"name",
			"Ensure this field has no more than 255 characters.",
		],
		["a kind missing", { name: "Q", config: {} }, "kind", "This field is required."],
		[
			"a kind not PostHog's",
			{ name: "Q", kind: "text", config: {} },
			"kind",
			'"text" is not a valid choice.',
		],
		["a kind null", { name: "Q", kind: null, config: {} }, "kind", "This field may not be null."],
		["a config missing", { name: "Q", kind: "boolean" }, "config", "This field is required."],
		[
			"a config null",
			{ name: "Q", kind: "boolean", config: null },
			"config",
			"This field may not be null.",
		],
		[
			"a config not a dict",
			{ name: "Q", kind: "boolean", config: [] },
			"config",
			"Invalid data. Expected a dictionary, but got list.",
		],
		[
			"an option's key, by its path",
			{
				name: "Q",
				kind: "categorical",
				config: {
					options: [
						{ key: "a", label: "A" },
						{ key: "b c", label: "B" },
					],
				},
			},
			"config.options[1].key",
			"`key` must use lowercase letters, numbers, underscores, or hyphens.",
		],
		[
			"a passing rule's threshold, by its path",
			{ name: "Q", kind: "numeric", config: { passing_rule: { operator: "gte", threshold: "3" } } },
			"config.passing_rule.threshold",
			"Provide a finite number.",
		],
		[
			"a passing rule's own refusal, at the rule",
			{
				name: "Q",
				kind: "categorical",
				config: {
					options: [{ key: "a", label: "A" }],
					passing_rule: { categories: ["a"], operator: "any" },
				},
			},
			"config.passing_rule",
			"Only category keys may be configured in this rule.",
		],
		[
			"a field PostHog's serializer does not take",
			{ name: "Q", kind: "boolean", config: {}, current_version: 2 },
			"current_version",
			"`current_version` is read only: leave it out",
		],
	] as const)("refuses %s on create", async (_name, body, attr, detail) => {
		const p = project();
		const response = await p.call("POST", ENDPOINT, body);
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({ type: "validation_error", attr, detail });
		expect(await p.flags.evaluationDocs("score_definition_version")).toEqual([]);
	});

	it.each([
		["zero", 0, "Ensure this value is greater than or equal to 1."],
		["text", "1", "A valid integer is required."],
		["null", null, "This field may not be null."],
	] as const)("refuses a base_version of %s", async (_name, baseVersion, detail) => {
		const p = project();
		const definition = await createDefinition(p);
		const response = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			config: defaultConfigForKind("categorical"),
			base_version: baseVersion,
		});
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({ attr: "base_version", detail });
	});

	it("refuses a version id that is not a UUID", async () => {
		const p = project();
		const definition = await createDefinition(p);
		const response = await p.call("GET", `${ENDPOINT}/${definition.id}/versions/1`);
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({ attr: "version", detail: "Must be a valid UUID." });
	});
});

describe("the list", () => {
	it("pages by limit and offset, by name unless asked", async () => {
		const p = project();
		for (const name of ["Charlie", "alpha", "Bravo"]) await createDefinition(p, { name });
		const first = await p.call("GET", `${ENDPOINT}?limit=2`);
		expect((first.body.score_definitions as Json[]).map((d) => d.name)).toEqual([
			"Bravo",
			"Charlie",
		]);
		expect(first.body.has_more).toBe(true);
		const second = await p.call("GET", `${ENDPOINT}?limit=2&offset=2`);
		expect((second.body.score_definitions as Json[]).map((d) => d.name)).toEqual(["alpha"]);
		expect(second.body.has_more).toBe(false);
	});

	it("orders by any of PostHog's fields, descending with a -, ties by name", async () => {
		const p = project();
		const b = await createDefinition(p, { name: "B", kind: "numeric" });
		p.clock.now += 1000;
		const a = await createDefinition(p, { name: "A", kind: "numeric" });
		p.clock.now += 1000;
		const c = await createDefinition(p, { name: "C", kind: "boolean" });
		await createNewVersion(p, a.id, { min: 1 });
		expect(ids(await p.call("GET", `${ENDPOINT}?order_by=-current_version`))).toEqual([
			a.id,
			b.id,
			c.id,
		]);
		expect(ids(await p.call("GET", `${ENDPOINT}?order_by=kind,-name`))).toEqual([c.id, b.id, a.id]);
		expect(ids(await p.call("GET", `${ENDPOINT}?order_by=-created_at`))).toEqual([
			c.id,
			a.id,
			b.id,
		]);
	});

	it("filters by kind", async () => {
		const p = project();
		const numeric = await createDefinition(p, { name: "N", kind: "numeric" });
		await createDefinition(p, { name: "B", kind: "boolean" });
		expect(ids(await p.call("GET", `${ENDPOINT}?kind=numeric`))).toEqual([numeric.id]);
	});

	it("searches the description too, in any case", async () => {
		const p = project();
		const definition = await createDefinition(p, { name: "Q" });
		await saved(p, definition.id, { description: "Rates HELPFULNESS" });
		await createDefinition(p, { name: "Other" });
		expect(ids(await p.call("GET", `${ENDPOINT}?search=helpful`))).toEqual([definition.id]);
	});

	it("reads archived as PostHog does: said once stripped, but read unstripped, so ' true' filters nothing", async () => {
		const p = project();
		const active = await createDefinition(p, { name: "A" });
		const archived = await createDefinition(p, { name: "B", archived: true });
		expect(ids(await p.call("GET", `${ENDPOINT}?archived=TRUE`))).toEqual([archived.id]);
		expect(ids(await p.call("GET", `${ENDPOINT}?archived=0`))).toEqual([active.id]);
		expect(ids(await p.call("GET", `${ENDPOINT}?archived=%20true`))).toEqual([
			active.id,
			archived.id,
		]);
	});

	it.each([
		["kind=text", "kind", "Select a valid choice. text is not one of the available choices."],
		[
			"order_by=name,bogus,-also",
			"order_by",
			"Select a valid choice. bogus is not one of the available choices.",
		],
		["archived=true&archived=false", "archived", "`archived` is given more than once"],
		["deleted=true", "deleted", expect.stringContaining("this path does not take `deleted`")],
	] as const)("refuses %s", async (query, attr, detail) => {
		const p = project();
		const response = await p.call("GET", `${ENDPOINT}?${query}`);
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({ attr, detail });
	});

	it("takes an empty kind, order_by or search as not sent, as django-filter does", async () => {
		const p = project();
		const definition = await createDefinition(p);
		const response = await p.call("GET", `${ENDPOINT}?kind=&order_by=,&search=`);
		expect(response.status).toBe(200);
		expect(ids(response)).toEqual([definition.id]);
	});
});

describe("versions, and changes that race", () => {
	it("lands both of two new versions sent without base_version, one on top of the other, as PostHog's lock queues them", async () => {
		const p = project();
		const definition = await createDefinition(p);
		p.flags.afterRead = async () => {
			await createNewVersion(p, definition.id, { options: [{ key: "first", label: "First" }] });
		};

		const response = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			config: { options: [{ key: "second", label: "Second" }] },
		});

		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(response.body.current_version).toBe(3);
		const versions = await p.call("GET", `${ENDPOINT}/${definition.id}/versions`);
		expect((versions.body.versions as Json[]).map((v) => [v.version, v.config])).toEqual([
			[3, { options: [{ key: "second", label: "Second" }] }],
			[2, { options: [{ key: "first", label: "First" }] }],
			[1, defaultConfigForKind("categorical")],
		]);
		expect(await versionsKept(p, definition.id)).toHaveLength(3);
	});

	it("loses no rename made through the API in the same millisecond a new version is written", async () => {
		// The clock does not move: each write still moves updated_at on, so the new version's
		// write, made against what it read before the rename, is refused and made again on top.
		const p = project();
		const definition = await createDefinition(p);
		p.flags.afterRead = async () => {
			const renamed = await p.call("PATCH", `${ENDPOINT}/${definition.id}`, { name: "Renamed" });
			expect(renamed.status).toBe(200);
		};

		const response = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			config: { options: [{ key: "next", label: "Next" }] },
		});

		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(response.body).toMatchObject({ name: "Renamed", current_version: 2 });
		expect((await kept(p, definition.id)).name).toBe("Renamed");
	});

	it("keeps a scorer whole where its write lands but fails to answer", async () => {
		const p = project();
		const definition = await createDefinition(p);
		p.flags.failWrite = "after";

		const response = await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			config: { options: [{ key: "kept", label: "Kept" }] },
		});

		expect(response.status).toBe(500);
		const refreshed = await kept(p, definition.id);
		expect(refreshed.current_version).toBe(2);
		const current = await p.call(
			"GET",
			`${ENDPOINT}/${definition.id}/versions/${refreshed.current_version_id}`,
		);
		expect(current.status).toBe(200);
		expect(current.body.config).toEqual({ options: [{ key: "kept", label: "Kept" }] });
	});

	it("leaves no version behind where a new scorer's write fails", async () => {
		const p = project();
		p.flags.failWrite = "before";
		const response = await p.call("POST", ENDPOINT, { name: "Q", kind: "boolean", config: {} });
		expect(response.status).toBe(500);
		expect(await p.flags.evaluationDocs("score_definition_version")).toEqual([]);
		expect(await p.flags.evaluationDocs("score_definition")).toEqual([]);
	});

	it("never reads a version that did not land, though its document was left behind", async () => {
		const p = project();
		const definition = await createDefinition(p);
		const orphan: Version = {
			id: uuidT(p.clock.now),
			definition_id: definition.id,
			version: 2,
			config: { options: [{ key: "orphan", label: "Orphan" }] },
			previous_version_id: definition.current_version_id,
			created_by: "admin",
			created_at: p.clock.now,
			updated_at: p.clock.now,
		};
		await p.flags.putEvaluationDoc("score_definition_version", orphan as unknown as EvaluationDoc);
		await p.call("POST", `${ENDPOINT}/${definition.id}/new_version`, {
			config: { options: [{ key: "landed", label: "Landed" }] },
		});

		const versions = await p.call("GET", `${ENDPOINT}/${definition.id}/versions`);
		expect(versions.body.count).toBe(2);
		expect((versions.body.versions as Json[]).map((v) => v.config)).toEqual([
			{ options: [{ key: "landed", label: "Landed" }] },
			defaultConfigForKind("categorical"),
		]);
		expect((await p.call("GET", `${ENDPOINT}/${definition.id}/versions/${orphan.id}`)).status).toBe(
			404,
		);
	});

	it("refuses a cursor of another scorer's versions", async () => {
		const p = project();
		const definition = await createDefinition(p);
		await createNewVersion(p, definition.id, { options: [{ key: "two", label: "Two" }] });
		const other = await createDefinition(p, { name: "Other" });
		const first = await p.call("GET", `${ENDPOINT}/${definition.id}/versions?limit=1`);
		const response = await p.call(
			"GET",
			`${ENDPOINT}/${other.id}/versions?cursor=${encodeURIComponent(first.body.next_cursor as string)}`,
		);
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("cursor");
	});
});
