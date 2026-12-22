/**
 * People found by their properties, in the app's router, against a stand-in
 * of the API: the filters' properties and operators kept in the URL, their
 * values typed on the page and never put there; a filter asked once it's
 * whole, all of them to match; and taken out.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, type, until } from "../../lib/stand-in.tsx";
import { filtersOf } from "./filters.ts";

const PERSON = {
	id: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b",
	properties: { email: "ada@example.com", plan: "pro" },
	created_at: "2026-11-01T09:00:00Z",
	is_identified: true,
	last_seen_at: "2026-11-09T09:00:00Z",
};

const answer = (sent: Sent) => {
	if (sent.method === "POST" && sent.path === "/query") {
		return Response.json({ kind: "persons", results: { persons: [PERSON], next_cursor: null } });
	}
	return undefined;
};

/** What each persons question asked, its filters among it. */
const asked = (sent: Sent[]) =>
	sent
		.filter((one) => one.method === "POST" && one.path === "/query")
		.map((one) => (one.body as { filters?: unknown }).filters ?? null);

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

const where = (filters: Array<{ key: string; op: string }>) =>
	`/people/?${new URLSearchParams({ where: JSON.stringify(filters) })}`;

test("asks a filter once its value is typed and applied, the value never in the URL", async () => {
	const app = await renderApp(where([{ key: "plan", op: "exact" }]), answer);
	unmount = app.unmount;
	// The property and operator came from the URL; the value didn't, so it's left out for now.
	expect(asked(app.sent)).toEqual([null]);
	expect(app.host.textContent).toContain("A filter without its value is left out");
	const value = app.host.querySelector('input[aria-label="Filter 1\'s value"]') as HTMLInputElement;
	type(value, "pro");
	await click(button("Apply"));
	expect(asked(app.sent).at(-1)).toEqual([
		{ type: "person", key: "plan", operator: "exact", value: "pro" },
	]);
	expect(app.router.state.location.search).toEqual({ where: [{ key: "plan", op: "exact" }] });
	expect(app.router.state.location.href).not.toContain("pro");
	expect(app.host.textContent).toContain("ada@example.com");
});

test("asks a filter that takes no value at once, and asks everyone once it's taken out", async () => {
	const app = await renderApp(where([{ key: "email", op: "is_set" }]), answer);
	unmount = app.unmount;
	expect(asked(app.sent)).toEqual([[{ type: "person", key: "email", operator: "is_set" }]]);
	await click(button("Take out filter 1"));
	expect(app.router.state.location.search).toEqual({});
	expect(asked(app.sent).at(-1)).toBeNull();
	expect(button("Filter by a property")).toBeTruthy();
});

test("adds a filter, its property yet to be picked, to the URL", async () => {
	const app = await renderApp("/people/", answer);
	unmount = app.unmount;
	await click(button("Filter by a property"));
	expect(app.router.state.location.search).toEqual({ where: [{ key: "", op: "exact" }] });
	expect(button("Add a filter")).toBeTruthy();
});

test("filters by every whole filter, numbers compared as numbers", () => {
	expect(
		filtersOf(
			[
				{ key: "seats", op: "gt" },
				{ key: "", op: "exact" },
				{ key: "plan", op: "is_not" },
				{ key: "email", op: "icontains" },
			],
			["10", "x", "free", ""],
		),
	).toEqual([
		{ type: "person", key: "seats", operator: "gt", value: 10 },
		{ type: "person", key: "plan", operator: "is_not", value: "free" },
	]);
});

test("keeps the list to people with an email in one press, and orders it from its card", async () => {
	// jsdom lays nothing out, and Kumo's tabs scroll the one pressed into sight.
	Reflect.set(Element.prototype, "scrollIntoView", () => {});
	const app = await renderApp("/people?order=created_at", answer);
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("ada@example.com"));
	expect(app.sent.find((one) => one.path === "/query")?.body).toMatchObject({
		order: "created_at",
	});
	await click(button("With an email"));
	await until(() => asked(app.sent).at(-1) !== null);
	expect(asked(app.sent).at(-1)).toEqual([{ type: "person", key: "email", operator: "is_set" }]);
	await click(button("Everyone"));
	expect(app.router.state.location.search).toEqual({ order: "created_at" });
});
