/**
 * What someone Access lets in may grant, from `ACCESS_SCOPES` and
 * `ACCESS_GROUP_SCOPES`, and the mistakes in the latter that must stop
 * sign-in rather than grant something unmeant.
 */

import { OAUTH_WRITES, PRESETS, READ_SCOPES } from "@plovent/api/scopes";
import { describe, expect, it } from "vitest";
import { accessProjects, accessScopes, groupProjects, groupScopes } from "./access.ts";
import { changesOf } from "./changes.ts";
import type { Env } from "./env.ts";
import { CAP_SCOPES, capOf } from "./scopes.ts";

const config = (vars: Partial<Env>) => vars as Env;

describe("what someone Access lets in may grant", () => {
	it("is ACCESS_SCOPES, each of their groups' scopes, and offline_access, in the server's order", () => {
		const env = config({
			ACCESS_GROUP_SCOPES: JSON.stringify({
				admins: ["sql:read", "person:read"],
				analysts: "event:read",
			}),
		});
		expect(accessScopes(env, [])).toBe("query:read offline_access");
		expect(accessScopes(env, ["analysts", "unmapped"])).toBe(
			"query:read event:read offline_access",
		);
		expect(accessScopes(env, [{ id: "g-7", name: "admins" }])).toBe(
			"query:read person:read sql:read offline_access",
		);
		expect(accessScopes(env, [{ id: "analysts" }, 42, null])).toBe(
			"query:read event:read offline_access",
		);
		// No groups claim at all: everyone's share.
		expect(accessScopes(env, undefined)).toBe("query:read offline_access");
		// ACCESS_SCOPES empty: a group is needed for anything.
		expect(accessScopes(config({ ...env, ACCESS_SCOPES: "" }), ["analysts"])).toBe(
			"event:read offline_access",
		);
	});

	it("takes presets, each as what it covers of OAuth's: its reads, and the writes OAuth offers", () => {
		const env = config({
			ACCESS_SCOPES: "viewer",
			ACCESS_GROUP_SCOPES: JSON.stringify({
				analysts: "analyst",
				admins: ["admin"],
				flags: "local_evaluation",
			}),
		});
		const viewer = READ_SCOPES.filter((scope) =>
			(PRESETS.viewer as readonly string[]).includes(scope),
		);
		expect(accessScopes(env, [])).toBe([...viewer, "offline_access"].join(" "));
		expect(accessScopes(env, ["analysts"])).toBe([...READ_SCOPES, "offline_access"].join(" "));
		// An admin's adds the writes OAuth offers, and no other, and full access to grant, which its
		// template has (API.md §3.2, §5.45); an editor's the same, less destinations'. And the
		// app's own writes, for the project's proxy secrets, which OAuth never offers (§8). It is
		// everything, and stored marked so (`capOf`).
		expect(accessScopes(env, ["admins"])).toBe(
			[
				...READ_SCOPES,
				...OAUTH_WRITES,
				"full_access",
				"offline_access",
				"token:write",
				"project:write",
				// Deciding change requests: a person's, never an assistant's (§5.45).
				"change_request:write",
				// The props editor: a person's, never an assistant's (§5.67).
				"slot_draft:write",
				"*",
			].join(" "),
		);
		// The dashboards and LLM traces an assistant reads are among them.
		for (const scope of ["dashboard:read", "llm_analytics:read"])
			expect(accessScopes(env, ["analysts"]).split(" ")).toContain(scope);
		expect(accessScopes(env, ["flags"]).split(" ")).toContain("feature_flag:read");
		// An editor's, less destinations', which send data out and are beyond an editor.
		expect(groupScopes({ ACCESS_GROUP_SCOPES: '{"editors": "editor"}' }).get("editors")).toEqual([
			...READ_SCOPES,
			...OAUTH_WRITES.filter((scope) => scope !== "hog_function:write"),
			"slot_draft:write",
			"full_access",
		]);
	});

	it("is everything only where ACCESS_SCOPES or a group of theirs names it, never for what their groups come to", () => {
		const env = config({
			ACCESS_GROUP_SCOPES: JSON.stringify({
				editors: "editor",
				keys: "token:write project:write",
				owners: "admin",
			}),
		});
		// An editor's full access and the app's own writes, from two groups: the three a cap was
		// read as everything by until 2026-11-12. Theirs is what the groups give, and no more.
		const both = accessScopes(env, ["editors", "keys"]);
		expect(both).toBe(
			[
				...READ_SCOPES,
				...OAUTH_WRITES.filter((scope) => scope !== "hog_function:write"),
				"full_access",
				"offline_access",
				"token:write",
				"project:write",
				"slot_draft:write",
			].join(" "),
		);
		expect(capOf(both)).toEqual(both.split(" "));
		expect(changesOf({ scopes: both })).not.toContain("person:write");
		// A group that is everything, by its name for it: marked, and so every scope there is.
		for (const groups of [["owners"], ["keys", "owners"]]) {
			const theirs = accessScopes(env, groups);
			expect(theirs.split(" ").at(-1), groups.join(" ")).toBe("*");
			expect(capOf(theirs), groups.join(" ")).toEqual(expect.arrayContaining([...CAP_SCOPES]));
			expect(changesOf({ scopes: theirs }), groups.join(" ")).toContain("person:write");
		}
		// And everyone's share, where ACCESS_SCOPES names it.
		expect(accessScopes(config({ ACCESS_SCOPES: "all_access" }), []).split(" ")).toContain("*");
		expect(accessScopes(config({ ACCESS_SCOPES: "editor token:write project:write" }), [])).toBe(
			both,
		);
		// The mark is no name: a group's is refused, and everyone's gives none.
		expect(() => groupScopes({ ACCESS_GROUP_SCOPES: '{"owners": "*"}' })).toThrow("not among");
		expect(accessScopes(config({ ACCESS_SCOPES: "*" }), []).split(" ")).not.toContain("*");
	});

	it("refuses ACCESS_GROUP_SCOPES it cannot read, or naming what is not a scope", () => {
		expect(() => groupScopes({ ACCESS_GROUP_SCOPES: "analysts=event:read" })).toThrow(
			"ACCESS_GROUP_SCOPES is not JSON",
		);
		expect(() => groupScopes({ ACCESS_GROUP_SCOPES: '["event:read"]' })).toThrow("not an object");
		expect(() => groupScopes({ ACCESS_GROUP_SCOPES: '{"admins": 1}' })).toThrow(
			'gives "admins" something other than scopes',
		);
		expect(() => groupScopes({ ACCESS_GROUP_SCOPES: '{"admins": "sql:write"}' })).toThrow(
			'gives "admins" sql:write, not among',
		);
		// offline_access is everyone's already: no group needs it.
		expect(() => groupScopes({ ACCESS_GROUP_SCOPES: '{"a": "offline_access"}' })).toThrow(
			"not among",
		);
		expect(groupScopes({})).toEqual(new Map());
	});
});

describe("which projects someone Access lets in acts on", () => {
	it("is the default alone until groups are given some, then ACCESS_PROJECTS and their groups'", () => {
		// Neither set: none kept, which is the default project, as for a token issued naming none.
		expect(accessProjects(config({}), ["anyone"])).toBeNull();
		expect(accessProjects(config({ ACCESS_PROJECTS: "*" }), ["anyone"])).toBe("*");
		const env = config({
			ACCESS_GROUP_PROJECTS: JSON.stringify({ "shop-team": "shop", agency: ["shop", "blog"] }),
		});
		expect(accessProjects(env, ["shop-team"])).toBe("shop");
		expect(accessProjects(env, ["agency", "shop-team"])).toBe("shop blog");
		expect(accessProjects(env, [{ id: "g-1", name: "agency" }])).toBe("shop blog");
		// Groups given projects, ACCESS_PROJECTS not set: someone in none has none.
		expect(accessProjects(env, ["staff"])).toBe("");
		expect(accessProjects(env, undefined)).toBe("");
		// Everyone's share, then their groups'.
		expect(accessProjects(config({ ...env, ACCESS_PROJECTS: "docs" }), ["agency"])).toBe(
			"docs shop blog",
		);
		expect(accessProjects(config({ ...env, ACCESS_PROJECTS: "*" }), ["staff"])).toBe("*");
		expect(accessProjects(config({ ACCESS_PROJECTS: "" }), ["staff"])).toBe("");
	});

	it("refuses ACCESS_GROUP_PROJECTS and ACCESS_PROJECTS it cannot read, or naming no project", () => {
		expect(() => groupProjects({ ACCESS_GROUP_PROJECTS: "shop-team=shop" })).toThrow(
			"ACCESS_GROUP_PROJECTS is not JSON",
		);
		expect(() => groupProjects({ ACCESS_GROUP_PROJECTS: '["shop"]' })).toThrow("not an object");
		expect(() => groupProjects({ ACCESS_GROUP_PROJECTS: '{"a": 1}' })).toThrow(
			"something other than projects' ids",
		);
		expect(() => groupProjects({ ACCESS_GROUP_PROJECTS: '{"a": "shop b:c"}' })).toThrow(
			"gives b:c, which no project is called",
		);
		expect(() => accessProjects(config({ ACCESS_PROJECTS: "shop?" }), [])).toThrow(
			"ACCESS_PROJECTS gives shop?",
		);
		expect(groupProjects({})).toEqual(new Map());
	});
});
