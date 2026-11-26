// Templates and limits (API.md §3.2, §5.45): a credential is limited unless
// full access was chosen, by a full-access template or `full_access: true`;
// limits follow the credential, never a guess at who is behind it; a limited
// credential issues only limited ones; and the template is shown wherever a
// credential is, and named by every refusal of the policy.

import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";
import { accessOf, PRESETS } from "./scopes.ts";

const ONE_RULE = {
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "percentage_rollout",
			targeting: { properties: [] },
			rollout_percentage: 1,
			on_rollout_miss: "return_default",
			value: true,
		},
	],
};

function setup() {
	const flags = new MemoryFlagStore();
	void flags.changeProjectSettings({ agent_writes: { approvals: false } }, 0);
	const p = libraryProject(nodeSql(), { flags });
	const issue = async (body: Json, by?: string) => p.call("POST", "/v0/tokens", body, by);
	return { ...p, issue };
}

describe("a credential's template", () => {
	it("is limited unless full access was chosen", () => {
		expect(accessOf(["agent"], undefined)).toEqual({ template: "agent", limited: true });
		expect(accessOf(["viewer"], undefined)).toEqual({ template: "viewer", limited: true });
		expect(accessOf(["feature_flag:write"], undefined)).toEqual({
			template: "custom",
			limited: true,
		});
		expect(accessOf(["editor"], undefined)).toEqual({ template: "editor", limited: false });
		expect(accessOf(["admin"], undefined)).toEqual({ template: "admin", limited: false });
		expect(accessOf(["all_access"], undefined)).toEqual({ template: "all_access", limited: false });
		expect(accessOf(["*"], undefined)).toEqual({ template: "admin", limited: false });
		expect(accessOf(["feature_flag:write"], true)).toEqual({ template: "custom", limited: false });
		expect(accessOf(["editor"], false)).toEqual({ template: "editor", limited: true });
		expect(accessOf(["agent", "session_recording:read"], undefined)).toEqual({
			template: "agent",
			limited: true,
		});
		expect(typeof accessOf(["agent"], true)).toBe("string");
		expect(typeof accessOf(["agent", "editor"], undefined)).toBe("string");
	});

	it("`agent` holds what the loop needs, recordings among it, and no rows of events or people", () => {
		const agent: readonly string[] = PRESETS.agent;
		for (const scope of [
			"query:read",
			"insight:read",
			"dashboard:read",
			"error_tracking:read",
			// Since 2026-10-16: what a visit was, to diagnose it, never what its recording masks.
			"session_recording:read",
			"project:read",
			"activity_log:read",
			"feature_flag:write",
			"experiment:write",
			"annotation:write",
			// Since 2026-10-21: context for the next agent, a skill waiting for a person's approval.
			"event_definition:write",
			"property_definition:write",
			"llm_skill:write",
			// And destinations, to read and to propose: each that would send anew waits for a person.
			"hog_function:read",
			"hog_function:write",
			// And alerts, and the insights they watch: made at once, their destinations waiting.
			"insight:write",
			"alert:write",
			// Since 2026-11-09: issues triaged and their diagnoses asked for, the diagnosis config a person's.
			"error_tracking:write",
		]) {
			expect(agent).toContain(scope);
		}
		// Not the project's settings, which reach consent and privacy: a person's, as test-account filters are.
		for (const scope of [
			"person:read",
			"event:read",
			"sql:read",
			"session_recording:write",
			"project:write",
		]) {
			expect(agent).not.toContain(scope);
		}
	});
});

describe("issuing a token", () => {
	it("is on the `agent` template unless its scopes are named: limited, without a warning", async () => {
		const p = setup();
		const made = await p.issue({ label: "ci" });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({ template: "agent", limited: true });
		expect(made.body.scopes).toEqual(PRESETS.agent);
		expect(made.body).not.toHaveProperty("warning");
	});

	it("gives full access only by choosing it, and says so plainly", async () => {
		const p = setup();
		const editor = await p.issue({ label: "me", scopes: ["editor"] });
		expect(editor.body).toMatchObject({ template: "editor", limited: false });
		expect(editor.body.warning).toContain("skips the project's rollout limits");

		const custom = await p.issue({ label: "flags", scopes: ["feature_flag:write"] });
		expect(custom.body).toMatchObject({ template: "custom", limited: true });
		expect(custom.body).not.toHaveProperty("warning");

		const chosen = await p.issue({
			label: "flags, full",
			scopes: ["feature_flag:write"],
			full_access: true,
		});
		expect(chosen.body).toMatchObject({ template: "custom", limited: false });
		expect(chosen.body.warning).toContain("automatic guardrail rollback");

		const held = await p.issue({ label: "editor, held", scopes: ["editor"], full_access: false });
		expect(held.body).toMatchObject({ template: "editor", limited: true });
	});

	it("refuses `agent` with full access: the agent template is the limited one", async () => {
		const p = setup();
		for (const body of [
			{ label: "x", scopes: ["agent"], full_access: true },
			{ label: "x", scopes: ["agent", "editor"] },
		]) {
			const refused = await p.issue(body);
			expect(refused.status).toBe(400);
			expect(refused.body).toMatchObject({ code: "contradictory", attr: "full_access" });
		}
	});

	it("by a limited credential, issues only limited ones, with no more scopes than it has", async () => {
		const p = setup();
		const agent = (await p.issue({ label: "ci", scopes: ["agent", "token:write"] })).body
			.token as string;
		const full = await p.issue(
			{ label: "x", scopes: ["feature_flag:write"], full_access: true },
			agent,
		);
		expect(full.status).toBe(403);
		expect(full.body).toMatchObject({
			code: "limited_issuer",
			extra: { template: "agent", limited: true },
		});
		// Editor's scopes are more than it has, before they are full access.
		expect((await p.issue({ label: "x", scopes: ["editor"] }, agent)).body).toMatchObject({
			code: "missing_scope",
		});
		const fewer = await p.issue({ label: "fewer", scopes: ["feature_flag:write"] }, agent);
		expect(fewer.status).toBe(201);
		expect(fewer.body).toMatchObject({ template: "custom", limited: true });
		const more = await p.issue({ label: "more", scopes: ["person:read"] }, agent);
		expect(more.body).toMatchObject({ code: "missing_scope" });
	});

	it("by a limited credential holding `*`, passes on what is held by name only where it holds it by name", async () => {
		const p = setup();
		// Everything, limited: no approver, no build's, no server's, and reads no form's answers (§3.2).
		const all = (await p.issue({ label: "all, held", scopes: ["*"], full_access: false })).body
			.token as string;
		for (const scopes of [
			["approver"],
			["change_request:write"],
			["release:write"],
			["conversion:write"],
			["form_submission:read"],
		]) {
			const refused = await p.issue({ label: "x", scopes }, all);
			expect(refused.status, scopes.join()).toBe(403);
			expect(refused.body, scopes.join()).toMatchObject({ code: "missing_scope" });
		}
		expect((await p.issue({ label: "x", scopes: ["approver"] }, all)).body.extra).toEqual({
			scope: "change_request:write",
		});
		// What `*` does give a limited credential, and `*` itself, limited as it is.
		const flags = await p.issue({ label: "flags", scopes: ["feature_flag:write"] }, all);
		expect(flags.body).toMatchObject({ template: "custom", limited: true });
		const same = await p.issue({ label: "same", scopes: ["*"], full_access: false }, all);
		expect(same.status).toBe(201);
		expect(same.body).toMatchObject({ limited: true });
		// And what the token it issued holds through `*` is no more than its own.
		const again = await p.issue({ label: "x", scopes: ["approver"] }, same.body.token as string);
		expect(again.body).toMatchObject({ code: "missing_scope" });

		// Held by name, it is passed on, and nothing else that is.
		const named = (
			await p.issue({
				label: "a build's, issuing",
				scopes: ["build", "token:write"],
			})
		).body.token as string;
		expect((await p.issue({ label: "build", scopes: ["release:write"] }, named)).status).toBe(201);
		expect((await p.issue({ label: "x", scopes: ["conversion:write"] }, named)).body).toMatchObject(
			{
				code: "missing_scope",
				extra: { scope: "conversion:write" },
			},
		);

		// Full access holds them all through `*`, as before.
		for (const scopes of [["approver"], ["release:write"], ["conversion:write"]]) {
			expect((await p.issue({ label: "x", scopes })).status).toBe(201);
		}
	});
});

describe("a credential's limits, shown", () => {
	it("in `GET /v0`, and in the token list", async () => {
		const p = setup();
		const agent = (await p.issue({ label: "ci", scopes: ["agent", "token:write"] })).body
			.token as string;
		const me = (await p.issue({ label: "me", scopes: ["editor", "token:write"] })).body
			.token as string;
		expect((await p.call("GET", "/v0", undefined, agent)).body.token).toMatchObject({
			template: "agent",
			limited: true,
		});
		expect((await p.call("GET", "/v0", undefined, me)).body.token).toMatchObject({
			template: "editor",
			limited: false,
		});
		expect((await p.call("GET", "/v0")).body.token).toMatchObject({
			template: "admin",
			limited: false,
		});
		const listed = (await p.call("GET", "/v0/tokens")).body.tokens as Json[];
		expect(listed.map((one) => [one.label, one.template, one.limited])).toEqual([
			["ci", "agent", true],
			["me", "editor", false],
		]);
	});

	it("named by the policy's refusals, and kept in the change record", async () => {
		const p = setup();
		const agent = (await p.issue({ label: "ci" })).body.token as string;
		const me = (await p.issue({ label: "me", scopes: ["editor"] })).body.token as string;
		expect(
			(await p.call("POST", "/v0/flags", { key: "beta", filters: ONE_RULE }, agent)).status,
		).toBe(201);
		const whole = await p.call("PATCH", "/v0/flags/beta", { name: "Beta" }, agent);
		expect(whole.status).toBe(403);
		expect(whole.body).toMatchObject({
			code: "agent_narrow_only",
			extra: { template: "agent", limited: true },
		});
		expect(whole.body.detail).toContain("This credential is on the `agent` template");
		// The same change with full access is no one's to refuse.
		expect((await p.call("PATCH", "/v0/flags/beta", { name: "Beta" }, me)).status).toBe(200);

		const entries = (await p.call("GET", "/v0/activity")).body.entries as Json[];
		expect(entries.map((entry) => [entry.activity, entry.template, entry.limited])).toEqual([
			["updated", "editor", false],
			["created", "agent", true],
		]);
		expect(((await p.call("GET", "/v0/activity?limited=true")).body.entries as Json[]).length).toBe(
			1,
		);
	});

	it("keep the policy's settings for full access", async () => {
		const p = setup();
		const agent = (await p.issue({ label: "ci", scopes: ["agent", "project:write"] })).body
			.token as string;
		for (const body of [{ agent_writes: { ceiling: 100 } }, { guardrails: { limited: false } }]) {
			const refused = await p.call("PATCH", "/v0/project/settings", body, agent);
			expect(refused.status).toBe(403);
			expect(refused.body).toMatchObject({
				code: "agent_no_limits",
				extra: { template: "agent", limited: true },
			});
		}
		const me = (await p.issue({ label: "me", scopes: ["admin"] })).body.token as string;
		expect(
			(await p.call("PATCH", "/v0/project/settings", { guardrails: { full_access: true } }, me))
				.body.guardrails,
		).toMatchObject({ limited: true, full_access: true });
	});
});
