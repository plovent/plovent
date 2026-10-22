/**
 * Written definitions in the record of changes (API.md §4.6, §5.45): every
 * write to an event's or a property's definition, whoever makes it, kept as
 * an `EventDefinition` or a `PropertyDefinition` entry with the definition
 * before and after, and put back as the entry says it was, where nothing was
 * written since. Through `handleApi` over a real `LibraryDO` on
 * `node:sqlite`, the record a `MemoryFlagStore`'s.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

type Entry = Json & { id: number };

function project() {
	const p = libraryProject(nodeSql());
	return {
		...p,
		/** The record's entries of one scope, newest first. */
		entries: async (scope: string) => {
			const listed = await p.call("GET", `/v0/activity?scope=${scope}`);
			expect(listed.status, JSON.stringify(listed.body)).toBe(200);
			return listed.body.entries as Entry[];
		},
		entry: async (id: number) => (await p.call("GET", `/v0/activity/${id}`)).body as Entry,
		/** What is written about an event, as the library object keeps it: null for nothing. */
		event: async (name: string) =>
			(await p.library.eventDefinitions()).find((one) => one.name === name) ?? null,
	};
}

describe("an event's definition written", () => {
	it("is recorded made, changed and forgotten, whoever writes it, before and after", async () => {
		const p = project();
		const agent = await p.issue(["event_definition:write", "activity_log:read"]);
		const made = await p.call(
			"PATCH",
			"/v0/events/signed_up",
			{ description: "An account made" },
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(200);
		p.later();
		await p.call("PATCH", "/v0/events/signed_up", { tags: ["Growth"], verified: true });
		// A write that changes nothing is recorded nowhere.
		await p.call("PATCH", "/v0/events/signed_up", { tags: ["growth"] });
		p.later();
		expect((await p.call("DELETE", "/v0/events/signed_up")).status).toBe(204);
		const [forgotten, changed, first] = await p.entries("EventDefinition");
		expect(first).toMatchObject({
			scope: "EventDefinition",
			item_id: "signed_up",
			item_key: "signed_up",
			activity: "created",
			limited: true,
			exposure: "none",
			reversible: true,
		});
		expect(changed).toMatchObject({ activity: "updated", limited: false });
		expect(forgotten).toMatchObject({ activity: "deleted" });
		const whole = await p.entry(changed?.id as number);
		expect(whole.before).toMatchObject({
			description: "An account made",
			tags: [],
			verified: false,
		});
		expect(whole.after).toMatchObject({ tags: ["growth"], verified: true, verified_by: "admin" });
		// Never when or by whom it was last written: the entry says that.
		expect(whole.after).not.toHaveProperty("updated_at");
		expect(whole.changes).toEqual(
			expect.arrayContaining([
				{ field: "tags", before: [], after: ["growth"] },
				{ field: "verified", before: false, after: true },
			]),
		);
		expect((await p.entries("EventDefinition")).length).toBe(3);
	});
});

describe("a property's definition written", () => {
	it("is recorded by whose it is and its name", async () => {
		const p = project();
		await p.call("PATCH", "/v0/properties/group/plan?group_type_index=0", {
			property_type: "String",
		});
		await p.call("PATCH", "/v0/properties/event/$browser", { hidden: true });
		const [browser, plan] = await p.entries("PropertyDefinition");
		expect(plan).toMatchObject({ item_id: "group/0/plan", item_key: "plan", activity: "created" });
		expect(browser).toMatchObject({ item_id: "event/$browser", item_key: "$browser" });
		const listed = await p.call(
			"GET",
			`/v0/activity?scope=PropertyDefinition&item_id=${encodeURIComponent("event/$browser")}`,
		);
		expect((listed.body.entries as Entry[]).map((one) => one.item_key)).toEqual(["$browser"]);
	});
});

describe("a definition's change put back", () => {
	it("writes it back as it was, recorded as a change of its own, and forgets one made", async () => {
		const p = project();
		await p.call("PATCH", "/v0/events/signed_up", { description: "Kept", tags: ["a"] });
		const agent = await p.issue(["event_definition:write", "activity_log:read"]);
		await p.call(
			"PATCH",
			"/v0/events/signed_up",
			{ description: "Planted text", hidden: true },
			agent,
		);
		const [changed, made] = await p.entries("EventDefinition");
		const dry = await p.call(
			"POST",
			`/v0/activity/${changed?.id}/revert`,
			{ dry_run: true },
			agent,
		);
		expect(dry.body).toMatchObject({
			dry_run: true,
			changes: expect.arrayContaining([
				{ field: "description", before: "Planted text", after: "Kept" },
			]),
		});
		expect((await p.event("signed_up"))?.description).toBe("Planted text");
		const reverted = await p.call("POST", `/v0/activity/${changed?.id}/revert`, {}, agent);
		expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
		expect(reverted.body).toMatchObject({ changed: true, scope: "EventDefinition" });
		expect(await p.event("signed_up")).toMatchObject({ description: "Kept", hidden: false });
		const revert = await p.entry(reverted.body.activity_id as number);
		expect(revert).toMatchObject({ activity: "reverted", reverts: changed?.id });
		expect((await p.entry(changed?.id as number)).reverted_by).toBe(revert.id);
		// Once only.
		expect((await p.call("POST", `/v0/activity/${changed?.id}/revert`, {})).status).toBe(409);
		// The one that made it, put back over the revert: forced by a person, as it changed since.
		const stale = await p.call("POST", `/v0/activity/${made?.id}/revert`, {}, agent);
		expect(stale.status).toBe(409);
		expect(stale.body).toMatchObject({ code: "changed_since" });
		const forced = await p.call("POST", `/v0/activity/${made?.id}/revert`, { force: true });
		expect(forced.status, JSON.stringify(forced.body)).toBe(200);
		expect(await p.event("signed_up")).toBeNull();
	});

	it("writes a forgotten one back, and needs the definition's own write scope", async () => {
		const p = project();
		await p.call("PATCH", "/v0/properties/person/email", { description: "Where we write" });
		await p.call("DELETE", "/v0/properties/person/email");
		const [forgotten] = await p.entries("PropertyDefinition");
		const reader = await p.issue(["activity_log:read", "event_definition:write"]);
		const refused = await p.call("POST", `/v0/activity/${forgotten?.id}/revert`, {}, reader);
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ extra: { scope: "property_definition:write" } });
		const back = await p.call("POST", `/v0/activity/${forgotten?.id}/revert`, {});
		expect(back.status, JSON.stringify(back.body)).toBe(200);
		const people = await p.library.propertyDefinitions({ type: "person", group_type_index: null });
		expect(people).toEqual([
			expect.objectContaining({ name: "email", description: "Where we write" }),
		]);
	});
});
