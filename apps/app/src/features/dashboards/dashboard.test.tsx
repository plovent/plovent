/**
 * Saved insights and dashboards, in the app's router, against a stand-in of
 * the API: the insights listed; a dashboard's tiles at their saved boxes,
 * each insight answered with the dashboard's filters laid over it (and a
 * window a viewer picked) and a text's markdown shown; a tile taken off, a
 * note added and changed, the tiles arranged, the filters edited, the
 * dashboard renamed and duplicated, and a change held for approval said;
 * a dashboard made and opened.
 */

import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, settle, type } from "../../lib/stand-in.tsx";

const insight = (id: number, name: string, question: Record<string, unknown>) => ({
	id,
	short_id: `short${id}`,
	name,
	derived_name: null,
	description: null,
	question,
	display: { chart: "ActionsTable" },
	favorited: false,
	tags: [],
	deleted: false,
	dashboard_tiles: id === 12 ? [{ id: 7, dashboard_id: 4 }] : [],
	created_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:u1",
	last_modified_at: "2026-11-01T09:00:00Z",
	last_modified_by: "oauth:u1",
	updated_at: "2026-11-01T09:00:00Z",
});

const BROWSERS = insight(12, "Browsers", { v: 1, kind: "sql", query: "SELECT browser FROM x" });
const SIGNUPS = insight(13, "Sign-ups", { v: 1, kind: "trend", series: [{ event: "signed up" }] });

const DASHBOARD = {
	id: 4,
	name: "Weekly",
	description: "",
	pinned: false,
	tags: [],
	filters: {},
	creation_mode: "default",
	deleted: false,
	created_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:u1",
	tiles: [
		{
			id: 7,
			order: 0,
			layouts: { sm: { x: 0, y: 0, w: 12, h: 5 } },
			color: null,
			filters_overrides: {},
			show_description: null,
			transparent_background: null,
			insight: BROWSERS,
			text: null,
		},
		{
			id: 8,
			order: 1,
			layouts: { sm: { x: 0, y: 5, w: 6, h: 2 } },
			color: null,
			filters_overrides: {},
			show_description: null,
			transparent_background: null,
			insight: null,
			text: {
				id: 1,
				body: "Read with the **release notes**.",
				created_at: "2026-11-01T09:00:00Z",
				created_by: "oauth:u1",
				last_modified_at: "2026-11-01T09:00:00Z",
				last_modified_by: null,
			},
		},
	],
};

const answer = (sent: Sent) => {
	const { method, path } = sent;
	if (method === "GET" && path.startsWith("/insights?"))
		return Response.json({ insights: [BROWSERS, SIGNUPS], has_more: false });
	if (method === "GET" && path === "/dashboards/4") return Response.json(DASHBOARD);
	if (method === "GET" && path.startsWith("/dashboards?"))
		return Response.json({ dashboards: [DASHBOARD], has_more: false });
	if (method === "GET" && path === "/insights/12/answer?dashboard=4")
		return Response.json({
			insight: { id: 12, short_id: "short12" },
			question: BROWSERS.question,
			answer: {
				kind: "sql",
				results: { columns: ["browser"], types: ["string"], rows: [["Firefox"]], has_more: false },
				meta: { timezone: "UTC", source: "raw", cached: true },
			},
		});
	if (method === "GET" && path.startsWith("/insights/12/answer?dashboard=4&filters_override="))
		return Response.json({
			insight: { id: 12, short_id: "short12" },
			question: BROWSERS.question,
			answer: {
				kind: "sql",
				results: { columns: ["browser"], types: ["string"], rows: [["Safari"]], has_more: false },
				meta: { timezone: "UTC", source: "raw", cached: true },
			},
		});
	if (method === "POST" && path === "/dashboards/4/delete_tile")
		return new Response(null, { status: 204 });
	if (method === "PATCH" && path === "/dashboards/4") return Response.json(DASHBOARD);
	if (method === "POST" && path === "/dashboards/4/create_text_tile")
		return Response.json({}, { status: 201 });
	if (method === "POST" && path === "/dashboards/4/update_text_tile") return Response.json({});
	if (method === "POST" && path === "/dashboards")
		return Response.json({ ...DASHBOARD, id: 9, name: "Launch", tiles: [] }, { status: 201 });
	if (method === "GET" && path === "/dashboards/9")
		return Response.json({ ...DASHBOARD, id: 9, name: "Launch", tiles: [] });
	return undefined;
};

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

test("lists the saved insights by name and kind", async () => {
	const app = await renderApp("/insights", answer);
	unmount = app.unmount;
	expect(app.host.textContent).toContain("Browsers");
	expect(app.host.textContent).toContain("SQL");
	expect(app.host.textContent).toContain("Sign-ups");
	expect(app.host.textContent).toContain("Trend");
	expect(app.sent[0]).toMatchObject({
		method: "GET",
		path: "/insights?limit=200",
		project: "shop",
	});
});

test("shows a dashboard's tiles, answered on it, and takes one off", async () => {
	const app = await renderApp("/dashboards/4", answer);
	unmount = app.unmount;
	expect(app.host.querySelector("h1")?.textContent).toBe("Weekly");
	// The insight answered with the dashboard's filters over it; the text as written.
	expect(app.sent).toContainEqual(
		expect.objectContaining({ method: "GET", path: "/insights/12/answer?dashboard=4" }),
	);
	expect(app.host.textContent).toContain("Firefox");
	expect(app.host.textContent).toContain("Read with the release notes.");
	expect(app.host.querySelector("strong")?.textContent).toBe("release notes");
	const offs = [...app.host.querySelectorAll('button[aria-label="Take it off the dashboard"]')];
	expect(offs).toHaveLength(2);
	await click(offs[0] as HTMLElement);
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/dashboards/4/delete_tile",
		project: "shop",
		body: { tile_id: 7 },
	});
});

test("makes a dashboard by its name, and opens it", async () => {
	const app = await renderApp("/dashboards", answer);
	unmount = app.unmount;
	expect(app.host.textContent).toContain("Weekly");
	type(
		app.host.querySelector('input[aria-label="The new dashboard\'s name"]') as HTMLInputElement,
		"Launch",
	);
	await click(button("New dashboard"));
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/dashboards",
		project: "shop",
		body: { name: "Launch" },
	});
	expect(app.router.state.location.pathname).toBe("/dashboards/9");
	expect(app.host.querySelector("h1")?.textContent).toBe("Launch");
});

/** The tile's box on the grid, as its style says it. */
const boxOf = (host: HTMLElement, tile: number) => {
	const style = (host.querySelector(`[data-tile="${tile}"]`) as HTMLElement).style;
	return ["--x", "--y", "--w", "--h"].map((name) => Number(style.getPropertyValue(name)));
};

const bodiesOf = (sent: Sent[], method: string, path: string) =>
	sent.filter((one) => one.method === method && one.path === path).map((one) => one.body);

test("lays the tiles out where they were saved", async () => {
	const app = await renderApp("/dashboards/4", answer);
	unmount = app.unmount;
	// Grid columns and rows count from 1.
	expect(boxOf(app.host, 7)).toEqual([1, 1, 12, 5]);
	expect(boxOf(app.host, 8)).toEqual([1, 6, 6, 2]);
	expect(app.host.textContent).toContain("None: each insight asks its own question.");
});

test("arranges the tiles by their buttons and sizes, and saves the boxes that changed", async () => {
	const app = await renderApp("/dashboards/4", answer);
	unmount = app.unmount;
	await click(button("Arrange"));
	expect(app.host.textContent).toContain("Arranging the tiles");
	expect(button("Move Browsers up").disabled).toBe(true);
	await click(button("Move Note up"));
	// The note first, the insight below it; the focus kept on the note, its up button now off.
	expect(boxOf(app.host, 8)).toEqual([1, 1, 6, 2]);
	expect(boxOf(app.host, 7)).toEqual([1, 3, 12, 5]);
	expect(document.activeElement?.getAttribute("data-arrange")).toBe("8:handle");
	expect(app.host.textContent).toContain("Note moved up: row 1, column 1 of 12.");
	// The note made large: a whole row. A tab scrolls itself into view, which jsdom can't.
	if (!("scrollIntoView" in Element.prototype)) {
		Reflect.set(Element.prototype, "scrollIntoView", () => {});
	}
	const large = [...app.host.querySelectorAll('[aria-label="Note\'s width"] [role="tab"]')].find(
		(tab) => tab.textContent === "Large",
	) as HTMLElement;
	await click(large);
	expect(boxOf(app.host, 8)).toEqual([1, 1, 12, 2]);
	// Moved by the arrow keys from its handle.
	const handle = app.host.querySelector('[data-arrange="8:handle"]') as HTMLElement;
	act(() => {
		handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
	});
	await settle();
	expect(boxOf(app.host, 8)).toEqual([1, 6, 12, 2]);
	await click(button("Move Note up"));
	await click(button("Save the layout"));
	expect(bodiesOf(app.sent, "PATCH", "/dashboards/4")).toEqual([
		{
			tiles: [
				{ id: 8, layouts: { sm: { x: 0, y: 0, w: 12, h: 2 } } },
				{ id: 7, layouts: { sm: { x: 0, y: 2, w: 12, h: 5 } } },
			],
		},
	]);
	expect(app.host.textContent).not.toContain("Arranging the tiles");
});

test("says a change held for approval", async () => {
	const app = await renderApp("/dashboards/4", (sent) =>
		sent.method === "PATCH" && sent.path === "/dashboards/4"
			? Response.json(
					{ approval_required: true, detail: "held", request: { id: 3 } },
					{ status: 202 },
				)
			: answer(sent),
	);
	unmount = app.unmount;
	await click(button("Arrange"));
	await click(button("Move Note up"));
	await click(button("Save the layout"));
	expect(app.host.textContent).toContain("Waiting for approval");
});

test("adds a note below the tiles, and changes one", async () => {
	const app = await renderApp("/dashboards/4", answer);
	unmount = app.unmount;
	await click(button("Add a note"));
	type(app.host.querySelector("textarea") as HTMLTextAreaElement, "# Launch week");
	await click(button("Add the note"));
	expect(bodiesOf(app.sent, "POST", "/dashboards/4/create_text_tile")).toEqual([
		{ body: "# Launch week", layouts: { sm: { x: 0, y: 7, w: 6, h: 3 } } },
	]);
	expect(app.host.textContent).not.toContain("A new note");
	await click(button("Edit the note"));
	const field = app.host.querySelector("textarea") as HTMLTextAreaElement;
	expect(field.value).toBe("Read with the **release notes**.");
	type(field, "Read with the changelog.");
	await click(button("Save the note"));
	expect(bodiesOf(app.sent, "POST", "/dashboards/4/update_text_tile")).toEqual([
		{ tile_id: 8, body: "Read with the changelog." },
	]);
});

test("shows the dashboard's filters, edits them, and views it over another window unsaved", async () => {
	const filtered = {
		...DASHBOARD,
		filters: {
			window: { from: "-90d" },
			filters: [
				{ type: "event", key: "$browser", operator: "exact", value: "Chrome" },
				{ type: "cohort", key: "id", value: 4 },
			],
		},
	};
	const app = await renderApp("/dashboards/4?over=30d", (sent) =>
		sent.method === "GET" && sent.path === "/dashboards/4" ? Response.json(filtered) : answer(sent),
	);
	unmount = app.unmount;
	const shown = app.host.querySelector('[aria-label="The dashboard\'s filters"]')?.textContent;
	expect(shown).toContain("The last 90 days");
	expect(shown).toContain("$browser is Chrome");
	expect(shown).toContain("In cohort 4");
	// The window picked laid over the dashboard's, for this view alone.
	expect(app.sent).toContainEqual(
		expect.objectContaining({
			method: "GET",
			path: `/insights/12/answer?${new URLSearchParams({
				dashboard: "4",
				filters_override: JSON.stringify({ window: { from: "-30d" } }),
			})}`,
		}),
	);
	expect(app.host.textContent).toContain("Safari");
	expect(app.host.textContent).toContain(
		"Viewed over the last 30 days in place of the last 90 days, for this view alone",
	);
	expect(bodiesOf(app.sent, "PATCH", "/dashboards/4")).toEqual([]);
	await click(button("Edit filters"));
	type(app.host.querySelector('input[value="Chrome"]') as HTMLInputElement, "Firefox");
	// The cohort's filter, which the form can't say, taken out whole.
	const outs = [...app.host.querySelectorAll('button[aria-label="Take out this filter"]')];
	expect(outs).toHaveLength(2);
	await click(outs[1] as HTMLElement);
	await click(button("Save filters"));
	expect(bodiesOf(app.sent, "PATCH", "/dashboards/4")).toEqual([
		{
			filters: {
				window: { from: "-90d" },
				filters: [{ type: "event", key: "$browser", operator: "exact", value: "Firefox" }],
			},
		},
	]);
});

test("renames and describes a dashboard in place", async () => {
	const app = await renderApp("/dashboards/4", answer);
	unmount = app.unmount;
	await click(button("Rename"));
	type(app.host.querySelector('input[value="Weekly"]') as HTMLInputElement, "Weekly review");
	type(app.host.querySelector("textarea") as HTMLTextAreaElement, "Mondays, with the team.");
	await click(button("Save"));
	expect(bodiesOf(app.sent, "PATCH", "/dashboards/4")).toEqual([
		{ name: "Weekly review", description: "Mondays, with the team." },
	]);
	expect(app.host.textContent).not.toContain("Name and description");
});

test("duplicates a dashboard, and opens the copy", async () => {
	const app = await renderApp("/dashboards/4", answer);
	unmount = app.unmount;
	await click(button("Duplicate"));
	await click(button("Make the copy"));
	expect(bodiesOf(app.sent, "POST", "/dashboards")).toEqual([
		{ name: "Weekly (Copy)", use_dashboard: 4 },
	]);
	expect(app.router.state.location.pathname).toBe("/dashboards/9");
});
