/**
 * Presets: what each stands for, held to the rule it is named by, so a scope
 * added later is placed in each by a decision; and a token issued by naming
 * them, as `POST /v0/tokens` takes them.
 */

import { describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { expandScopes, GRANTS, PRESET_NAMES, PRESETS, SCOPES } from "./scopes.ts";
import { MemoryTokenStore } from "./tokens.ts";

const READS = SCOPES.filter((scope) => scope.endsWith(":read"));
const WRITES = SCOPES.filter((scope) => !scope.endsWith(":read"));

/** What an editor may not do: erase or delete people's data, run the project, grant, or move data in or out. */
const NOT_EDITORS = new Set<string>([
	"person:write",
	"session_recording:write",
	"project:write",
	"token:write",
	"hog_function:write",
	"batch_export:write",
	"integration:write",
	"external_data_source:write",
	"llm_provider_key:write",
	// The approver's (§5.45): an editor with full access decides by its write scopes already, and
	// one issued limited is held by the agent policy, which deciding requests would lift.
	"change_request:write",
	// A server's (§5.61): it brings revenue in, which experiments are judged by, as an import brings rows.
	"conversion:write",
]);

/** Reads of people's rows, or of what they wrote: none of them a viewer's. */
const ROWS = [
	"event:read",
	"person:read",
	"sql:read",
	"cohort:read",
	"session_recording:read",
	"session_recording_playlist:read",
	"project:read",
	"ingestion_warning:read",
	"heatmap:read",
	"survey:read",
	"error_tracking:read",
	"logs:read",
	"tracing:read",
	"llm_analytics:read",
	"hog_function:read",
	"endpoint:read",
	"warehouse_view:read",
];

describe("presets", () => {
	it("name only scopes there are", () => {
		for (const name of PRESET_NAMES) {
			for (const scope of PRESETS[name]) expect(GRANTS, `${name}: ${scope}`).toContain(scope);
		}
	});

	it("give a viewer no reads of people's rows, and nothing to write", () => {
		for (const scope of PRESETS.viewer) {
			expect(ROWS, scope).not.toContain(scope);
			expect(scope.endsWith(":read"), scope).toBe(true);
		}
		expect(PRESETS.viewer).toContain("query:read");
		expect(PRESETS.viewer).toContain("dashboard:read");
	});

	it("give an analyst every read and no write, and an editor every write but those placed beyond it", () => {
		expect([...PRESETS.analyst]).toEqual(READS);
		const written = PRESETS.editor.filter((scope) => !scope.endsWith(":read"));
		// A write scope added later fails here until it is placed: an editor's, or not.
		expect([...written].sort()).toEqual(WRITES.filter((s) => !NOT_EDITORS.has(s)).sort());
		expect(PRESETS.editor.filter((scope) => scope.endsWith(":read"))).toEqual(READS);
	});

	it("give an admin everything, and PostHog's presets what PostHog's give", () => {
		expect(PRESETS.admin).toEqual(["*"]);
		expect(PRESETS.all_access).toEqual(["*"]);
		expect(PRESETS.read_only_access).toEqual(PRESETS.analyst);
		expect(PRESETS.local_evaluation).toEqual(["feature_flag:read"]);
	});

	it("stand for their scopes among others, each once, and `*` for all", () => {
		expect(expandScopes(["viewer", "sql:read", "query:read"])).toEqual([
			...PRESETS.viewer,
			"sql:read",
		]);
		expect(expandScopes(["viewer", "admin"])).toEqual(["*"]);
		expect(expandScopes(["nope"])).toEqual(["nope"]);
	});
});

describe("a token issued by preset", () => {
	const ADMIN = "admin-secret-for-tests";
	const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
	const tokens = new MemoryTokenStore();
	const issue = async (scopes: string[], bearer = ADMIN) => {
		const response = await handleApi(
			new Request("https://example.com/v0/tokens", {
				method: "POST",
				headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
				body: JSON.stringify({ label: "t", scopes }),
			}),
			ENV,
			{ tokens, now: () => Date.parse("2026-10-04T12:00:00Z") },
		);
		return {
			status: response?.status,
			body: (await response?.json()) as { scopes: string[]; token: string },
		};
	};

	it("is kept as the scopes it stands for", async () => {
		expect((await issue(["viewer"])).body.scopes).toEqual([...PRESETS.viewer]);
		expect((await issue(["viewer", "sql:read"])).body.scopes).toEqual([
			...PRESETS.viewer,
			"sql:read",
		]);
		expect((await issue(["admin"])).body.scopes).toEqual(["*"]);
		expect((await issue(["nope"])).status).toBe(400);
	});

	it("is no more than its issuer holds", async () => {
		const analyst = (await issue(["analyst", "token:write"])).body.token;
		expect((await issue(["viewer"], analyst)).status).toBe(201);
		const editor = await issue(["editor"], analyst);
		expect(editor.status).toBe(403);
	});
});
