/**
 * A cohort edited from its page, in the app's router, against a stand-in of
 * the API: a rename sends its name alone, never its conditions as they
 * were, so the project's policy doesn't hold it as a change to who's in it;
 * conditions changed are sent.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, type, until } from "../../lib/stand-in.tsx";

const COHORT = {
	id: 4,
	name: "Pro plan",
	description: "",
	is_static: false,
	// As PostHog writes one: a group holding one group.
	filters: {
		properties: {
			type: "OR",
			values: [
				{
					type: "AND",
					values: [{ type: "person", key: "plan", operator: "exact", value: "pro" }],
				},
			],
		},
	},
	count: null,
	version: 2,
	created_at: "2026-11-01T09:00:00Z",
	updated_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:me",
	realtime: null,
};

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

const answer = (sent: Sent) => {
	if (sent.path === "/cohorts/4") return Response.json({ ...COHORT, ...(sent.body as object) });
	if (sent.path === "/query") {
		return Response.json({
			kind: "persons",
			results: { persons: [], next_cursor: null },
			meta: { timezone: "UTC", source: "raw", cached: false },
		});
	}
	if (sent.path.startsWith("/principals")) return Response.json({ principals: [] });
	if (sent.path === "/cohorts") return Response.json({ cohorts: [COHORT] });
	return undefined;
};

/** The field a label names, wherever it is on the page. */
function field(label: string) {
	const found = [...document.body.querySelectorAll("label")].find(
		(one) => one.textContent?.trim() === label,
	);
	const input =
		(found?.htmlFor && document.getElementById(found.htmlFor)) ||
		found?.querySelector("input, textarea");
	if (!input) throw new Error(`no field "${label}" in: ${document.body.textContent}`);
	return input as HTMLInputElement | HTMLTextAreaElement;
}

const patches = (sent: Sent[]) =>
	sent.filter((one) => one.method === "PATCH").map((one) => one.body);

test("renames it with its name alone: its conditions, unchanged, aren't sent", async () => {
	const app = await renderApp("/cohorts/4", answer);
	unmount = app.unmount;
	await click(button("Edit"));
	// Its conditions are the form's to edit, and left as they are.
	expect(field("Value").value).toBe("pro");
	type(field("Name"), "Pro");
	await click(button("Save"));
	expect(patches(app.sent)).toEqual([{ name: "Pro" }]);
});

test("sends its conditions where they changed", async () => {
	const app = await renderApp("/cohorts/4", answer);
	unmount = app.unmount;
	await click(button("Edit"));
	type(field("Value"), "team");
	await click(button("Save"));
	expect(patches(app.sent)).toEqual([
		{
			filters: {
				properties: {
					type: "AND",
					values: [{ type: "person", key: "plan", operator: "exact", value: "team" }],
				},
			},
		},
	]);
});

test("asks nothing where nothing changed", async () => {
	const app = await renderApp("/cohorts/4", answer);
	unmount = app.unmount;
	await click(button("Edit"));
	await click(button("Save"));
	expect(patches(app.sent)).toEqual([]);
	// The form is closed.
	expect(() => button("Save")).toThrow();
});

/** An anonymous visitor's distinct id: shaped as a person's id, and none's. */
const ANONYMOUS = "0190F3C4-5d6e-7f80-9a1b-2c3d4e5f6a7b";
const PERSON = "aaaaaaaa-0000-4000-8000-000000000001";

test("adds a pasted id shaped as a person's as a distinct id where it names no person", async () => {
	const members = new Set<string>();
	const app = await renderApp("/cohorts/5", (sent) => {
		if (sent.path === "/cohorts/5" && sent.method === "GET") {
			return Response.json({ ...COHORT, id: 5, is_static: true, filters: null, count: 0 });
		}
		if (sent.path === "/cohorts/5/persons" && sent.method === "POST") {
			const body = sent.body as { person_ids?: string[]; distinct_ids?: string[] };
			const persons: string[] = [];
			const unnamed: string[] = [];
			for (const id of body.person_ids ?? []) (id === PERSON ? persons : unnamed).push(id);
			// A distinct id is matched as written.
			for (const id of body.distinct_ids ?? []) {
				if (id === ANONYMOUS) persons.push("bbbbbbbb-0000-4000-8000-000000000002");
				else unnamed.push(id);
			}
			for (const id of persons) members.add(id);
			return Response.json({ count: members.size, persons, not_found: unnamed });
		}
		return answer(sent);
	});
	unmount = app.unmount;
	type(field("Add people"), `${ANONYMOUS}\n${PERSON}\nnobody-9`);
	await click(button("Add 3"));
	await until(() => document.body.textContent.includes("in it now"));
	const added = app.sent
		.filter((one) => one.path === "/cohorts/5/persons" && one.method === "POST")
		.map((one) => one.body);
	expect(added).toEqual([
		{ person_ids: [ANONYMOUS.toLowerCase(), PERSON], distinct_ids: ["nobody-9"] },
		// It named no person: tried again as the distinct id it was pasted as.
		{ distinct_ids: [ANONYMOUS] },
	]);
	expect(document.body.textContent).toContain("2 added; 2 in it now.");
	expect(document.body.textContent).toContain("1 named no one: nobody-9");
});
