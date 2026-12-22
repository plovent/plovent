/**
 * Saved insights and dashboards, in the app's router, against a stand-in of
 * the API: the insights listed; a dashboard's tiles at their saved boxes,
 * each insight answered with the dashboard's filters laid over it (and a
 * window a viewer picked) and a text's markdown shown; a tile taken off
 * once confirmed, a note added and changed, the tiles arranged by buttons,
 * keys, a pointer's drag and a corner's resize, a tile's own filters set
 * and cleared, the dashboard's filters edited, interval and test accounts
 * included, the dashboard renamed and duplicated, and a change held for
 * approval said; a dashboard made and opened.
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

/** A tile's menu opened, and one of its items chosen. */
async function fromMenu(tile: string, item: string) {
	await click(button(`${tile}: more`));
	const found = [...document.body.querySelectorAll('[role="menuitem"]')].find(
		(one) => one.textContent?.trim() === item,
	);
	if (!found) throw new Error(`no "${item}" in ${tile}'s menu: ${document.body.textContent}`);
	await click(found as HTMLElement);
}

/** A select's trigger, by its name. */
/** A select by the name a person hears: its own label, or the visible one it points at (Kumo 2.19 on). */
const selectNamed = (label: string) =>
	[...document.body.querySelectorAll<HTMLElement>('[role="combobox"]')].find(
		(one) =>
			one.getAttribute("aria-label") === label ||
			(one.getAttribute("aria-labelledby") ?? "")
				.split(/\s+/u)
				.some((id) => id !== "" && document.getElementById(id)?.textContent?.trim() === label),
	) ?? null;

const triggerOf = (label: string) => selectNamed(label) as HTMLElement;

/** A select opened, and one of its options chosen. */
async function pick(label: string, option: string) {
	await click(triggerOf(label));
	const found = [...document.body.querySelectorAll('[role="option"]')].find(
		(one) => one.textContent?.trim() === option,
	);
	if (!found) throw new Error(`no "${option}" in ${label}: ${document.body.textContent}`);
	await click(found as HTMLElement);
}

/** What a tile says. */
const tileText = (tile: number) =>
	document.body.querySelector(`[data-tile="${tile}"]`)?.textContent;

/** Settles until `check` holds, as a change read afresh can take a while on a loaded machine. */
async function until(check: () => boolean) {
	for (let i = 0; i < 100 && !check(); i++) await settle(1);
}

const dialogOpen = () => document.body.querySelector('[role="dialog"]') !== null;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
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
	// Each tile's menu offers to take it off; nothing goes until it's confirmed.
	await fromMenu("Note", "Take it off the dashboard");
	await click(button("Cancel"));
	await fromMenu("Browsers", "Take it off the dashboard");
	expect(bodiesOf(app.sent, "POST", "/dashboards/4/delete_tile")).toEqual([]);
	expect(document.body.textContent).toContain("Take Browsers off the dashboard?");
	await click(button("Take it off"));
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
	await click(button("New dashboard"));
	type(document.body.querySelector('input[maxlength="400"]') as HTMLInputElement, "Launch");
	await click(button("Make it"));
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/dashboards",
		project: "shop",
		body: { name: "Launch" },
	});
	expect(app.router.state.location.pathname).toBe("/dashboards/9");
	expect(app.host.querySelector("h1")?.textContent).toBe("Launch");
});

test("cuts the insights to a kind and orders them, in the URL", async () => {
	const app = await renderApp("/insights?sort=name", answer);
	unmount = app.unmount;
	const names = () => [...app.host.querySelectorAll("tbody a")].map((one) => one.textContent);
	expect(names()).toEqual(["Browsers", "Sign-ups"]);
	app.unmount();
	const cut = await renderApp("/insights?kind=Trend", answer);
	unmount = cut.unmount;
	expect([...cut.host.querySelectorAll("tbody a")].map((one) => one.textContent)).toEqual([
		"Sign-ups",
	]);
	cut.unmount();
	const none = await renderApp("/insights?kind=Paths", answer);
	unmount = none.unmount;
	expect(none.host.textContent).toContain("None of the 2 insights saved is of the kind “Paths”");
	await click(button("Show every kind"));
	expect(none.host.querySelectorAll("tbody a")).toHaveLength(2);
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

/** A pointer pressed on a handle, moved by `dx` and `dy`, and let go of (or Escape pressed). */
async function drag(handle: HTMLElement, dx: number, dy: number, end: "up" | "escape" = "up") {
	const at = (type: string, x: number, y: number) =>
		new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0 });
	act(() => {
		handle.dispatchEvent(at("pointerdown", 100, 100));
	});
	act(() => {
		handle.dispatchEvent(at("pointermove", 100 + dx / 2, 100 + dy / 2));
	});
	act(() => {
		handle.dispatchEvent(at("pointermove", 100 + dx, 100 + dy));
	});
	act(() => {
		handle.dispatchEvent(
			end === "up"
				? at("pointerup", 100 + dx, 100 + dy)
				: new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
	});
	await settle();
}

test("drags a tile to any cell and resizes one from its corner, the others moving out of the way", async () => {
	// The grid 1,200 pixels wide: a column every 101⅓, with its 16-pixel gap; a row every 72.
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
		this: HTMLElement,
	) {
		return DOMRect.fromRect({ width: this.classList.contains("dashboard-grid") ? 1200 : 0 });
	});
	const app = await renderApp("/dashboards/4", answer);
	unmount = app.unmount;
	await click(button("Arrange"));
	const handle = () => app.host.querySelector('[data-arrange="8:handle"]') as HTMLElement;
	const corner = () => app.host.querySelector('[data-arrange="7:resize"]') as HTMLElement;
	// The note dragged six columns right and five rows up: Browsers moves down out of its way.
	await drag(handle(), 608, -360);
	expect(boxOf(app.host, 8)).toEqual([7, 1, 6, 2]);
	expect(boxOf(app.host, 7)).toEqual([1, 3, 12, 5]);
	expect(app.host.textContent).toContain("Note moved: row 1, column 7 of 12.");
	expect(document.activeElement).toBe(handle());
	// Browsers dragged by its corner six columns narrower: it rises beside the note.
	await drag(corner(), -608, 0);
	expect(boxOf(app.host, 7)).toEqual([1, 1, 6, 5]);
	expect(app.host.textContent).toContain("Browsers is now 6 columns wide and 5 rows high.");
	// Escape puts a tile back where the drag began.
	await drag(handle(), -608, 0, "escape");
	expect(boxOf(app.host, 8)).toEqual([7, 1, 6, 2]);
	// The corner from the keyboard: a row taller.
	act(() => {
		corner().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
	});
	await settle();
	expect(boxOf(app.host, 7)).toEqual([1, 1, 6, 6]);
	expect(document.activeElement).toBe(corner());
	await click(button("Save the layout"));
	expect(bodiesOf(app.sent, "PATCH", "/dashboards/4")).toEqual([
		{
			tiles: [
				{ id: 7, layouts: { sm: { x: 0, y: 0, w: 6, h: 6 } } },
				{ id: 8, layouts: { sm: { x: 6, y: 0, w: 6, h: 2 } } },
			],
		},
	]);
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
	await fromMenu("Note", "Edit the note");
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

test("sets a tile's own filters from its menu, says them on it, and clears them once confirmed", async () => {
	let overrides: Record<string, unknown> = {};
	const app = await renderApp("/dashboards/4", (sent) => {
		if (sent.method === "GET" && sent.path === "/dashboards/4") {
			const [insightTile, note] = DASHBOARD.tiles;
			return Response.json({
				...DASHBOARD,
				tiles: [{ ...insightTile, filters_overrides: overrides }, note],
			});
		}
		if (sent.method === "PATCH" && sent.path === "/dashboards/4") {
			const tile = (sent.body as { tiles: { filters_overrides: Record<string, unknown> | null }[] })
				.tiles[0];
			overrides = tile?.filters_overrides ?? {};
		}
		return answer(sent);
	});
	unmount = app.unmount;
	await fromMenu("Browsers", "Filters for this tile");
	expect(document.body.textContent).toContain("Filters for Browsers");
	// Each choice unset is the dashboard's.
	expect(triggerOf("Window").textContent).toContain("The dashboard's");
	await pick("Window", "The last 7 days");
	await pick("Interval", "Weekly");
	await click(button("Save filters"));
	expect(bodiesOf(app.sent, "PATCH", "/dashboards/4")).toEqual([
		{ tiles: [{ id: 7, filters_overrides: { window: { from: "-7d" }, interval: "week" } }] },
	]);
	await until(() => !dialogOpen());
	expect(dialogOpen()).toBe(false);
	expect(tileText(7)).toContain("Last 7 days · Weekly · this tile");
	// Cleared: asked again in place first.
	await fromMenu("Browsers", "Filters for this tile");
	await click(button("Clear this tile's filters"));
	expect(bodiesOf(app.sent, "PATCH", "/dashboards/4")).toHaveLength(1);
	await click(button("Clear them"));
	expect(bodiesOf(app.sent, "PATCH", "/dashboards/4")[1]).toEqual({
		tiles: [{ id: 7, filters_overrides: null }],
	});
	await until(() => !dialogOpen());
	expect(tileText(7)).not.toContain("this tile");
});

test("sets the dashboard's interval and test accounts", async () => {
	const app = await renderApp("/dashboards/4", answer);
	unmount = app.unmount;
	await click(button("Edit filters"));
	expect(triggerOf("Interval").textContent).toContain("Each insight's own");
	await pick("Interval", "Daily");
	await pick("Test accounts", "Left out");
	await click(button("Save filters"));
	expect(bodiesOf(app.sent, "PATCH", "/dashboards/4")).toEqual([
		{ filters: { interval: "day", filter_test_accounts: true } },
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
